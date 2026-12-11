'use strict';
/**
 * scripts/lib/unlabeled_score.js
 *
 * Fallback for a resident field where the score follows the trainee's name
 * with no "EPA" label, e.g.
 *   Resident(s) PGY6/7: Samantha Lee 4
 *
 * Used by extract_personnel.js (to match the name without the digit) and
 * extract_epas.js (to send the score to manual review; it is never written
 * automatically). The label-based parsing always runs first: this applies only
 * to the content of a Resident(s) field (or its "and ..." continuation) that
 * has no EPA / "Trainee:" label anywhere in it.
 *
 * Matches only this shape: one name, then a separate final token 1-5 or NR.
 * Not matched (left to the existing logic / review):
 *   "Samantha Lee EPA: 4"        labeled: the normal rule handles it
 *   "Samantha Lee4", "Lee 6"     digit stuck to the name, or out of range
 *   "Samantha Lee PGY 4", "R 4"  a training level, not a score
 *   "A Smith and B Jones 4"      several names: whose score is it?
 *   "Samantha Lee 4 mm"          anything after the number
 */

const LABEL_RE = /\bEPA\b|\bTrainee\s*:/i;
const LEVEL_WORD_RE = /\b(?:PGY|R|level|year|yr|grade|no|number|#)\s*[-/]?$/i;

/**
 * @param {string} content  the text after "Resident(s) ...:" (or after "and")
 * @returns {{name: string, score: number|'NR'} | null}
 */
function splitUnlabeledScore(content) {
  const s = String(content ?? '').replace(/\s+/g, ' ').trim();
  if (!s || LABEL_RE.test(s)) return null;
  const m = s.match(/^(.+?)\s+([1-5]|NR)\.?$/i);
  if (!m) return null;
  const name = m[1].replace(/[\s,;:\-]+$/, '').trim();
  if (!/[A-Za-z]{2}/.test(name)) return null;   // needs an actual name
  if (/\d/.test(name)) return null;             // other digits: not this shape
  if (LEVEL_WORD_RE.test(name)) return null;    // "PGY 4", "R 4", "Level 3"
  if (/\band\b|[,&/|;]/i.test(name)) return null; // several names
  return { name, score: m[2].toUpperCase() === 'NR' ? 'NR' : Number(m[2]) };
}

module.exports = { splitUnlabeledScore };
