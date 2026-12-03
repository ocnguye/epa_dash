import { NextRequest, NextResponse } from 'next/server';
import { pool } from '@/lib/db';
import { requireUser, AuthError } from '@/lib/requireUser';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const me = await requireUser();

    // requireUser already loaded the trainee's id and name.
    // Note: /rprdash now gets these numbers from /api/rpr/cohort (trainee/overall blocks);
    // this route has no client caller left and is kept only for compatibility.
    const userId = Number(me.userId);
    const firstName = me.firstName || '';
    const lastName = me.lastName || '';

    // Parse optional score query param (1-4). Default to 4 for backward compatibility.
    const scoreParam = req.nextUrl.searchParams.get('score');
    const score = scoreParam ? parseInt(scoreParam, 10) : 4;
    if (Number.isNaN(score) || score < 1 || score > 4) {
      return NextResponse.json({ success: false, message: 'Invalid score parameter; must be 1,2,3 or 4' }, { status: 400 });
    }

    // define condition for "has RPR data"
    const hasRprCond = `(r.rpr_number_value IS NOT NULL OR (r.rpr_number_raw IS NOT NULL AND TRIM(r.rpr_number_raw) <> ''))`;
    // dynamic RPR condition for the requested score (score is a validated integer 1-4)
    const rprCond = `(r.rpr_number_value = ${score} OR UPPER(COALESCE(r.rpr_number_raw, '')) REGEXP 'RPR[[:space:]]*${score}|RPR${score}|RPR-${score}')`;

    // Trainee counts: restrict to reports that have extracted RPR data, then count/aggregate
    const [tRows] = await pool.execute(
      `SELECT
         COUNT(*) AS total_with_rpr,
         SUM(CASE WHEN ${rprCond} THEN 1 ELSE 0 END) AS disagree_count
       FROM rpr_reports r
       WHERE (
         r.trainee_id = ?
         OR r.trainee_id = CONCAT(?, ' ', ?)
         OR r.trainee_id = ?
         OR r.FIRST_RESIDENT = CONCAT(?, ' ', ?)
       )
       AND ${hasRprCond}
       `,
      [userId, firstName, lastName, me.username, firstName, lastName]
    );

    // Overall resident counts (all reports with RPR data)
    const [oRows] = await pool.execute(
      `SELECT
         SUM(CASE WHEN ${hasRprCond} THEN 1 ELSE 0 END) AS total_with_rpr,
         SUM(CASE WHEN ${rprCond} THEN 1 ELSE 0 END) AS disagree_count
       FROM rpr_reports r
       WHERE ${hasRprCond}
       `
    );

    const t = (tRows as any)[0] || { total_with_rpr: 0, disagree_count: 0 };
    const o = (oRows as any)[0] || { total_with_rpr: 0, disagree_count: 0 };

    const trainee = {
      total_with_rpr: Number(t.total_with_rpr) || 0,
      disagree_count: Number(t.disagree_count) || 0,
      disagree_percent: (Number(t.total_with_rpr) || 0) > 0 ? Number(((Number(t.disagree_count) || 0) / Number(t.total_with_rpr) * 100).toFixed(2)) : 0,
    };

    const overall = {
      total_with_rpr: Number(o.total_with_rpr) || 0,
      disagree_count: Number(o.disagree_count) || 0,
      disagree_percent: (Number(o.total_with_rpr) || 0) > 0 ? Number(((Number(o.disagree_count) || 0) / Number(o.total_with_rpr) * 100).toFixed(2)) : 0,
    };

    return NextResponse.json({ success: true, data: { trainee, overall } });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ success: false, message: err.message }, { status: err.status });
    }
    console.error('RPR aggregate error', err);
    return NextResponse.json({ success: false, message: 'Server error' }, { status: 500 });
  }
}
