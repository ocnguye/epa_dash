import { NextRequest, NextResponse } from 'next/server';
import { pool } from '@/lib/db';
import { requireUser, AuthError } from '@/lib/requireUser';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const me = await requireUser();

    // Parse optional score query param (1-4). If omitted, treat as ALL (null).
    const scoreParam = req.nextUrl.searchParams.get("score");
    const score = scoreParam ? parseInt(scoreParam, 10) : null;
    if (score !== null && (Number.isNaN(score) || score < 1 || score > 4))
      return NextResponse.json(
        { success: false, message: "Invalid score parameter; must be 1–4" },
        { status: 400 }
      );

    const userId = me.userId;

    const gb = (req.nextUrl.searchParams.get("groupBy") || "").toLowerCase();

    const groupColumnMap: Record<string, string> = {
      "procedure_name": "ProcedureName",
      "modality": "Modality",
      "patient_class": "PatientClass",
    };

    const column = groupColumnMap[gb] || "ProcedureName";

    // Build RPR condition: when score is provided we parameterize the pattern,
    // otherwise use a no-op condition so disagree_count becomes COUNT(*).
    const hasRprCond = `(r.rpr_number_value IS NOT NULL OR (r.rpr_number_raw IS NOT NULL AND TRIM(r.rpr_number_raw) <> ''))`;
    let scoreConditionSQL = '1=1';
    const scoreParams: any[] = [];
    if (score !== null) {
      scoreConditionSQL = `(r.rpr_number_value = ? OR UPPER(COALESCE(r.rpr_number_raw, '')) REGEXP ?)`;
      scoreParams.push(score);
      scoreParams.push(`RPR[[:space:]]*${score}|RPR${score}|RPR-${score}`);
    }

    // Strictly require the joined user to match the logged-in user so we only
    // return groups derived from that user's reports. (No fallback name matching.)
    const whereClauses: string[] = ['u.user_id = ?', hasRprCond];
    const params: any[] = [];

    // When score is provided the dataset is restricted to that score, so
    // disagree_count = COUNT(*). Placeholder order follows the SQL text:
    // SELECT-list placeholders (score omitted: none) come before WHERE ones.
    let sumExpr = `SUM(CASE WHEN ${scoreConditionSQL} THEN 1 ELSE 0 END) AS disagree_count`;
    if (score !== null) {
      whereClauses.push(scoreConditionSQL);
      params.push(userId, ...scoreParams);
      sumExpr = 'COUNT(*) AS disagree_count';
    } else {
      params.push(userId);
    }

    const sql = `
      SELECT
        COALESCE(r.${column}, 'Unspecified') AS grp,
        COUNT(*) AS total_with_rpr,
        ${sumExpr}
      FROM rpr_reports r
      LEFT JOIN users u ON r.trainee_id = u.user_id
      WHERE ${whereClauses.join(' AND ')}
      GROUP BY grp
      ORDER BY total_with_rpr DESC
      LIMIT 100
    `;

    const [rows] = await pool.execute(sql, params);

    const groups = (rows as any[]).map((r) => {
      const total = Number(r.total_with_rpr) || 0;
      const disagree = Number(r.disagree_count) || 0;

      return {
        group: r.grp,
        total_with_rpr: total,
        disagree_count: disagree,
        disagree_percent:
          total > 0 ? Number(((disagree / total) * 100).toFixed(2)) : 0,
      };
    });

    return NextResponse.json({ success: true, data: { groups } });
  } catch (err: any) {
    if (err instanceof AuthError) {
      return NextResponse.json({ success: false, message: err.message }, { status: err.status });
    }
    console.error("RPR breakdown error", err);
    return NextResponse.json(
      { success: false, message: "Server error", error: err.message },
      { status: 500 }
    );
  }
}
