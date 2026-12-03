import { NextRequest, NextResponse } from 'next/server';
import { pool } from '@/lib/db';
import { requireUser, AuthError } from '@/lib/requireUser';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    await requireUser();

    // fixed residency PGY per requirement
    const myPgy = 6;

    // Find distinct months (YYYY-MM) that have reports for this residency
    const sql = `
      SELECT DATE_FORMAT(DATE(r.EXAM_FINAL_DATE), '%Y-%m') AS mon, COUNT(*) AS cnt
      FROM rpr_reports r
      JOIN users u ON r.trainee_id = u.user_id
      WHERE u.pgy = ?
      GROUP BY mon
      ORDER BY mon DESC
    `;

    const [rows] = await pool.execute(sql, [myPgy]) as [any[], any];

    const months = (rows || []).map((r: any) => r.mon).filter(Boolean);
    return NextResponse.json({ success: true, data: months });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ success: false, message: err.message }, { status: err.status });
    }
    console.error('RPR residency months error', err);
    return NextResponse.json({ success: false, message: 'Server error', error: (err as Error).message }, { status: 500 });
  }
}
