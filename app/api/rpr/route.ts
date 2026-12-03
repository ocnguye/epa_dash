import { NextRequest, NextResponse } from 'next/server';
import { pool } from '@/lib/db';
import { requireUser, AuthError } from '@/lib/requireUser';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const me = await requireUser();

    // requireUser already loaded the trainee's id and name for the matching below.
    const userId = Number(me.userId);
    const firstName = me.firstName || '';
    const lastName = me.lastName || '';

    // Optional score filter (1-4) for returned reports.
    const scoreParam = req.nextUrl.searchParams.get('score');
    const score = scoreParam ? parseInt(scoreParam, 10) : null;
    if (score !== null && (Number.isNaN(score) || score < 1 || score > 4)) {
      return NextResponse.json({ success: false, message: 'Invalid score parameter; must be 1,2,3 or 4' }, { status: 400 });
    }

    // Return recent RPR reports only for this trainee (flexible matching similar to other APIs)
    let scoreFilter = '';
    const scoreParams: any[] = [];
    if (score !== null) {
      scoreFilter = ` AND (r.rpr_number_value = ? OR UPPER(COALESCE(r.rpr_number_raw, '')) REGEXP ?)`;
      scoreParams.push(score, `RPR[[:space:]]*${score}|RPR${score}|RPR-${score}`);
    }

    // Only the columns the RPR table reads. The full report text (FinalReport),
    // feedback, modality and patient class are not sent: no client uses them,
    // and they made up most of the payload on phones.
    const [rows] = await pool.execute(
      `SELECT
         r.Accession AS accession,
         r.ProcedureName AS procedure_name,
         r.FIRST_RESIDENT AS first_resident,
         r.SIGNING_MD AS signing_md,
         -- Return an ISO-like createdate string, coalescing to EXAM_FINAL_DATE when CREATEDATE is null
         DATE_FORMAT(COALESCE(r.CREATEDATE, r.EXAM_FINAL_DATE), '%Y-%m-%dT%T') AS createdate,
         -- Return EXAM_FINAL_DATE as an ISO-like string (or null)
         DATE_FORMAT(r.EXAM_FINAL_DATE, '%Y-%m-%dT%T') AS exam_final_date,
         r.rpr_number_raw AS rpr_number_raw,
         r.rpr_number_value AS rpr_number_value,
         u1.user_id AS trainee_user_id,
         CONCAT(u1.first_name, ' ', u1.last_name) AS trainee_name,
         u2.user_id AS attending_user_id,
         CONCAT(u2.first_name, ' ', u2.last_name) AS attending_name
       FROM rpr_reports r
       LEFT JOIN users u1 ON r.trainee_id = u1.user_id
       LEFT JOIN users u2 ON r.attending_id = u2.user_id
       WHERE (
         r.trainee_id = ?
         OR r.trainee_id = CONCAT(?, ' ', ?)
         OR r.trainee_id = ?
         OR r.FIRST_RESIDENT = CONCAT(?, ' ', ?)
       ) ${scoreFilter}
       ORDER BY COALESCE(r.CREATEDATE, r.EXAM_FINAL_DATE) DESC`,
      [userId, firstName, lastName, me.username, firstName, lastName, ...scoreParams]
    );

    return NextResponse.json({ success: true, data: rows });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ success: false, message: err.message }, { status: err.status });
    }
    console.error('RPR API error', err);
    return NextResponse.json({ success: false, message: 'Server error' }, { status: 500 });
  }
}
