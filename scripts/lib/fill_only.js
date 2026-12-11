'use strict';
/**
 * scripts/lib/fill_only.js
 *
 * Fill-only updates for derived columns on `reports` (used by
 * sync_report_personnel.js and extract_fluoroscopy.js). A column is written
 * only when it is currently empty. A stored value that differs from the newly
 * computed one is reported, never changed; a computed null never blanks a
 * stored value.
 */

const isEmpty = v => v == null || (typeof v === 'string' && v.trim() === '');

function sameValue(stored, next, numeric) {
  if (numeric) return Math.abs(Number(stored) - Number(next)) < 1e-4; // DECIMAL(12,4)
  return String(stored).trim() === String(next).trim();
}

/**
 * Compare computed values with what is stored.
 * @param {object} stored   row from the database (may be undefined)
 * @param {object} next     { column: computedValue }
 * @param {Set<string>} numericCols
 * @returns {{ fill: object, same: string[], differs: {col, stored, next}[] }}
 */
function planFill(stored, next, numericCols = new Set()) {
  const fill = {}, same = [], differs = [];
  for (const [col, value] of Object.entries(next)) {
    if (value == null) continue;                       // nothing computed: leave as is
    const cur = stored ? stored[col] : null;
    if (isEmpty(cur)) fill[col] = value;
    else if (sameValue(cur, value, numericCols.has(col))) same.push(col);
    else differs.push({ col, stored: cur, next: value });
  }
  return { fill, same, differs };
}

/**
 * UPDATE that sets each column only if it is still empty when the statement
 * runs, so a value written in the meantime is never overwritten either.
 * Column names come from the calling script, never from input.
 */
function fillUpdateSql(table, keyCol, fill, numericCols = new Set()) {
  const cols = Object.keys(fill);
  const sets = cols.map(c => numericCols.has(c)
    ? `\`${c}\` = CASE WHEN \`${c}\` IS NULL THEN ? ELSE \`${c}\` END`
    : `\`${c}\` = CASE WHEN \`${c}\` IS NULL OR \`${c}\` = '' THEN ? ELSE \`${c}\` END`);
  return { sql: `UPDATE \`${table}\` SET ${sets.join(', ')} WHERE \`${keyCol}\` = ?`, values: cols.map(c => fill[c]) };
}

module.exports = { isEmpty, planFill, fillUpdateSql };
