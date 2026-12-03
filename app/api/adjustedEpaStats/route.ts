/**
 * /api/adjustedEpaStats/route.ts
 *
 * Returns the procedure lookup map needed to hydrate computeAdjustedEpa():
 *
 *   procedureMedians  – median fluoro time and/or dose per procedure code,
 *                       keyed by proc_code (lowercased)
 *
 * Evaluator statistics (µe / σe per attending) are NOT returned here: the
 * trainee dashboard already receives them from /api/dashboard (evaluatorStats,
 * same AVG / population STD over the same rows), so computing them twice per
 * page load was wasted work. See lib/adjustedEpa.ts for how both are used.
 *
 * Accessible by: trainee | attending | admin
 *
 * ── Metric availability by scan type ─────────────────────────────────────────
 *
 *   Fluoroscopy  → fluoroscopy_time_minutes + fluoroscopy_dose_value
 *   CT           → fluoroscopy_dose_value only (time structurally NULL)
 *   Medians computed independently per metric so CT procedures still get
 *   a valid radiationDoseMedian with a null fluoroTimeMedian.
 */

import { NextRequest, NextResponse } from 'next/server';
import { pool } from '@/lib/db';
import { requireUser, AuthError } from '@/lib/requireUser';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface ProcedureMedianRow {
    proc_code: string;
    proc_desc: string;
    complexity: number | null;
    fluoro_time_median: number | null;
    fluoro_time_sample: number;
    dose_median: number | null;
    dose_sample: number;
    has_ct_reports: number;
}

export async function GET(req: NextRequest) {
    try {
        await requireUser(['trainee', 'attending', 'admin']);

        // ── Per-procedure medians + complexity ─────────────────────────────────

        const [procedureRows] = await pool.execute(`
            SELECT
                pt.proc_code,
                pt.proc_desc,
                pt.complexity,

                (
                    SELECT AVG(sub.fluoroscopy_time_minutes)
                    FROM (
                        SELECT
                            r2.fluoroscopy_time_minutes,
                            ROW_NUMBER() OVER (ORDER BY r2.fluoroscopy_time_minutes) AS rn,
                            COUNT(*)     OVER ()                                     AS cnt
                        FROM reports r2
                        WHERE r2.ProcedureCodeList = pt.proc_code
                          AND r2.fluoroscopy_time_minutes IS NOT NULL
                    ) sub
                    WHERE sub.rn IN (
                        FLOOR((sub.cnt + 1) / 2),
                        CEIL((sub.cnt + 1) / 2)
                    )
                )                                           AS fluoro_time_median,

                SUM(CASE WHEN r.fluoroscopy_time_minutes IS NOT NULL THEN 1 ELSE 0 END)
                                                            AS fluoro_time_sample,

                (
                    SELECT AVG(sub.fluoroscopy_dose_value)
                    FROM (
                        SELECT
                            r2.fluoroscopy_dose_value,
                            ROW_NUMBER() OVER (ORDER BY r2.fluoroscopy_dose_value) AS rn,
                            COUNT(*)     OVER ()                                   AS cnt
                        FROM reports r2
                        WHERE r2.ProcedureCodeList = pt.proc_code
                          AND r2.fluoroscopy_dose_value IS NOT NULL
                    ) sub
                    WHERE sub.rn IN (
                        FLOOR((sub.cnt + 1) / 2),
                        CEIL((sub.cnt + 1) / 2)
                    )
                )                                           AS dose_median,

                SUM(CASE WHEN r.fluoroscopy_dose_value IS NOT NULL THEN 1 ELSE 0 END)
                                                            AS dose_sample,

                SUM(CASE WHEN r.scan_type = 'CT' THEN 1 ELSE 0 END)
                                                            AS has_ct_reports

            FROM proc_types pt
            LEFT JOIN reports r ON r.ProcedureCodeList = pt.proc_code
            GROUP BY pt.proc_code, pt.proc_desc, pt.complexity
            ORDER BY pt.proc_code
        `);

        // ── Shape procedure medians ────────────────────────────────────────────

        const procedureMedians: Record<string, {
            procDesc: string;
            complexity: 1 | 2 | 3 | 4 | 5 | null;
            fluoroTimeMedian: number | null;
            fluoroTimeSample: number;
            radiationDoseMedian: number | null;
            radiationDoseSample: number;
            isCTProcedure: boolean;
        }> = {};

        for (const row of procedureRows as ProcedureMedianRow[]) {
            const key = row.proc_code.trim().toLowerCase();
            const rawComplexity = row.complexity != null ? Number(row.complexity) : null;
            const complexity =
                rawComplexity != null && rawComplexity >= 1 && rawComplexity <= 5
                    ? (rawComplexity as 1 | 2 | 3 | 4 | 5)
                    : null;

            procedureMedians[key] = {
                procDesc: row.proc_desc,
                complexity,
                fluoroTimeMedian: row.fluoro_time_median != null
                    ? parseFloat(String(row.fluoro_time_median))
                    : null,
                fluoroTimeSample: Number(row.fluoro_time_sample),
                radiationDoseMedian: row.dose_median != null
                    ? parseFloat(String(row.dose_median))
                    : null,
                radiationDoseSample: Number(row.dose_sample),
                isCTProcedure: Number(row.has_ct_reports) > 0,
            };
        }

        return NextResponse.json({
            success: true,
            procedureMedians,
        });

    } catch (err) {
        if (err instanceof AuthError) {
            return NextResponse.json({ success: false, message: err.message }, { status: err.status });
        }
        console.error('adjustedEpaStats error:', (err as Error).message);
        return NextResponse.json(
            { success: false, message: 'Server error' },
            { status: 500 }
        );
    }
}