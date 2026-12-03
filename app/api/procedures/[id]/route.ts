import { NextRequest, NextResponse } from 'next/server';
import { pool } from '@/lib/db';
import { requireUser, AuthError } from '@/lib/requireUser';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ALLOWED_STATUSES = ['not_required', 'feedback_requested', 'discussed'];

// PATCH /api/procedures/:reportId  { status, notes? }
// Sets the feedback status for a report the signed-in trainee was on, and
// returns that trainee's updated feedback counts so the dashboard can refresh
// its stats without reloading /api/dashboard.
export async function PATCH(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    let me;
    try {
        me = await requireUser(['trainee']);
    } catch (err) {
        if (err instanceof AuthError) {
            return NextResponse.json({ error: err.message }, { status: err.status });
        }
        console.error('Status update auth error:', err);
        return NextResponse.json({ error: 'Failed to update status' }, { status: 500 });
    }

    const { status, notes } = await request.json().catch(() => ({}));
    const { id } = await params;
    const reportId = Number(id);
    if (!Number.isInteger(reportId) || reportId <= 0) {
        return NextResponse.json({ error: 'Invalid report id' }, { status: 400 });
    }
    if (!ALLOWED_STATUSES.includes(status)) {
        return NextResponse.json({ error: 'Invalid status' }, { status: 400 });
    }

    // A trainee may only change feedback on a report they were a trainee on.
    const [onReport] = await pool.execute(
        `SELECT 1 FROM report_participants
         WHERE report_id = ? AND user_id = ? AND role = 'trainee' LIMIT 1`,
        [reportId, me.userId]
    );
    if ((onReport as any[]).length === 0) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        let affectedTotal = 0;
        if (status === 'feedback_requested') {
            // Create or update a triad row for every trainee x attending on this report
            const [res] = await connection.execute(
                `INSERT INTO feedback_requests (report_id, trainee_user_id, attending_user_id, status, requested_by, notes)
                 SELECT rp_t.report_id, rp_t.user_id, rp_a.user_id, ?, ?, ?
                 FROM report_participants rp_t
                 JOIN report_participants rp_a ON rp_t.report_id = rp_a.report_id
                 WHERE rp_t.role = 'trainee' AND rp_a.role = 'attending' AND rp_t.report_id = ?
                 ON DUPLICATE KEY UPDATE
                   status = VALUES(status),
                   requested_by = VALUES(requested_by),
                   notes = COALESCE(VALUES(notes), notes),
                   updated_at = NOW()`,
                [status, me.userId, notes || null, reportId]
            );
            affectedTotal = (res as any).affectedRows || 0;
        } else {
            // 'discussed' or 'not_required': applies to all triads so every participant sees the change
            const [res] = await connection.execute(
                'UPDATE feedback_requests SET status = ?, updated_at = NOW() WHERE report_id = ?',
                [status, reportId]
            );
            affectedTotal = (res as any).affectedRows || 0;
        }
        await connection.commit();

        // Same counts as /api/dashboard's stats.feedback_requested / feedback_discussed
        const [countRows] = await connection.execute(
            `SELECT COALESCE(SUM(status = 'feedback_requested'), 0) AS feedback_requested,
                    COALESCE(SUM(status = 'discussed'), 0)          AS feedback_discussed
             FROM feedback_requests WHERE trainee_user_id = ?`,
            [me.userId]
        );
        const c: any = (countRows as any[])[0] || {};
        return NextResponse.json({
            success: true,
            affectedRows: affectedTotal,
            stats: {
                feedback_requested: Number(c.feedback_requested) || 0,
                feedback_discussed: Number(c.feedback_discussed) || 0,
            },
        });
    } catch (err) {
        await connection.rollback().catch(() => {});
        console.error('Feedback update error:', err);
        return NextResponse.json({ error: 'Failed to update feedback' }, { status: 500 });
    } finally {
        connection.release();
    }
}
