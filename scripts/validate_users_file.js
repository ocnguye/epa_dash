#!/usr/bin/env node
/**
 * scripts/validate_users_file.js
 *
 * OFFLINE check of a new-users Excel file before it goes to
 * import_masterusers.js. It never connects to the database: it only reads the
 * workbook. The rules mirror import_masterusers.js and the users table:
 *   - required columns: first_name, last_name, username, role
 *   - first_name, last_name, username required on every row (username is
 *     NOT NULL in users and is needed to create a new user)
 *   - role is attending | trainee | admin
 *   - pgy (trainees) is a whole number 0-15; ignored on attendings
 *   - email looks like an address
 *   - length limits: first_name/last_name/username 100, email/preferred_name/pgy_note 255
 *   - no two rows share username, email, or first+last name within a role
 *   - a non-empty password cell is flagged: it would create a password-login
 *     account instead of an SSO-only one
 * Header names are matched the same way import_masterusers.js matches them
 * (case-insensitive; spaces/dashes become underscores; FirstName etc. accepted).
 * Review columns from make_new_users_template.js (source_name, report_count,
 * closest_existing_user, similarity) are ignored, as the importer ignores them.
 *
 * Usage:
 *   node scripts/validate_users_file.js <file.xlsx> [--sheet <name>]
 * Exit code 0 = clean, 1 = problems found (listed by Excel row number).
 */

'use strict';

const path = require('path');
const xlsx = require('xlsx');

const ROLES = ['attending', 'trainee', 'admin'];
const SKIP_LABELS = new Set(['fellows', 'attendings']);
const MAX_LEN = { first_name: 100, last_name: 100, username: 100, email: 255, preferred_name: 255, pgy_note: 255 };
const ALIASES = { firstname: 'first_name', lastname: 'last_name', preferredname: 'preferred_name', pgynote: 'pgy_note' };

const canon = h => {
  const k = String(h ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ALIASES[k.replace(/_/g, '')] || k;
};
const str = v => (v == null || String(v).trim() === '' ? null : String(v).trim());

function main() {
  const args = process.argv.slice(2);
  const file = args.find(a => !a.startsWith('--'));
  const si = args.indexOf('--sheet');
  const sheetArg = si >= 0 ? args[si + 1] : null;
  if (!file) {
    console.error('Usage: node scripts/validate_users_file.js <file.xlsx> [--sheet <name>]');
    process.exit(1);
  }

  const wb = xlsx.readFile(path.resolve(file));
  const sheetName = sheetArg || wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  if (!ws) {
    console.error(`[ERROR] Sheet "${sheetName}" not found. Sheets: ${wb.SheetNames.join(', ')}`);
    process.exit(1);
  }

  const headers = (xlsx.utils.sheet_to_json(ws, { header: 1, defval: null })[0] || []).map(canon);
  const missingCols = ['first_name', 'last_name', 'username', 'role'].filter(c => !headers.includes(c));
  if (missingCols.length) {
    console.error(`[ERROR] Missing column(s): ${missingCols.join(', ')}. Found: ${headers.join(', ')}`);
    process.exit(1);
  }

  const raw = xlsx.utils.sheet_to_json(ws, { defval: null, raw: true, blankrows: true });
  const problems = [];
  const warnings = [];
  const seen = new Map();
  const counts = { attending: 0, trainee: 0, admin: 0 };
  let skipped = 0;

  raw.forEach((r, i) => {
    const rowNum = i + 2;
    const o = {};
    for (const [k, v] of Object.entries(r)) o[canon(k)] = v;
    if (Object.values(o).every(v => str(v) == null)) return;
    const label = ['first_name', 'last_name', 'username']
      .map(k => (str(o[k]) || '').toLowerCase().replace(/[\s:]+$/g, ''))
      .find(v => SKIP_LABELS.has(v));
    if (label) { skipped++; return; }

    const role = (str(o.role) || '').toLowerCase();
    const errs = [];
    for (const f of ['first_name', 'last_name', 'username']) if (!str(o[f])) errs.push(`${f} is empty`);
    if (!ROLES.includes(role)) errs.push(`role must be attending/trainee/admin (got "${o.role ?? ''}")`);
    else counts[role]++;
    if (role !== 'attending' && str(o.pgy) != null) {
      const n = Number(str(o.pgy));
      if (!Number.isInteger(n) || n < 0 || n > 15) errs.push(`pgy must be a whole number 0-15 (got "${o.pgy}")`);
    }
    if (role === 'trainee' && str(o.pgy) == null) warnings.push(`row ${rowNum}: trainee has no pgy`);
    const email = str(o.email);
    if (email && !/^[^@\s]+@[^@\s]+$/.test(email)) errs.push(`email "${email}" doesn't look valid`);
    if (!email) warnings.push(`row ${rowNum}: no email, so SSO can't link this account automatically`);
    for (const [f, max] of Object.entries(MAX_LEN)) {
      const v = str(o[f]);
      if (v && v.length > max) errs.push(`${f} is longer than ${max} characters`);
    }
    if (str(o.password)) errs.push('password is filled in; leave it blank so the account is SSO-only');

    if (ROLES.includes(role)) {
      const keys = [];
      if (str(o.username)) keys.push(['username', `u|${str(o.username).toLowerCase()}|${role}`]);
      if (email) keys.push(['email', `e|${email.toLowerCase()}|${role}`]);
      if (str(o.first_name) && str(o.last_name)) {
        keys.push(['name', `n|${str(o.first_name).toLowerCase()}|${str(o.last_name).toLowerCase()}|${role}`]);
      }
      for (const [what, k] of keys) {
        if (seen.has(k)) errs.push(`same ${what} + role as row ${seen.get(k)}`);
        else seen.set(k, rowNum);
      }
    }
    for (const e of errs) problems.push(`row ${rowNum}: ${e}`);
  });

  console.log(`Sheet "${sheetName}": ${counts.attending} attending, ${counts.trainee} trainee, ${counts.admin} admin rows` +
    (skipped ? ` (${skipped} divider rows ignored)` : ''));
  if (warnings.length) { console.log(`\nWarnings (${warnings.length}):`); warnings.forEach(w => console.log(`  ${w}`)); }
  if (problems.length) {
    console.log(`\nProblems (${problems.length}) - fix these before importing:`);
    problems.forEach(p => console.log(`  ${p}`));
    process.exit(1);
  }
  console.log('\nClean: no problems found. No database was contacted.');
}

main();
