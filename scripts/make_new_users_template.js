#!/usr/bin/env node
/**
 * scripts/make_new_users_template.js
 *
 * Builds a starter workbook for import_masterusers.js from the names that
 * extract_personnel.js could not resolve (output/unmatched_people.csv).
 *
 * READ-ONLY on the database: it only SELECTs from users, to show the
 * closest existing user for each name. Many unmatched names are
 * misspellings of existing users; those rows should be DELETED from the
 * workbook and resolved in the resolve-names review (propose_resolutions.js) instead of creating a
 * duplicate account.
 *
 * Output: output/new_users_template.xlsx, one sheet in import_masterusers.js
 * format. There is deliberately no password column: import_masterusers.js
 * gives a blank password an unusable hash, so new accounts are SSO-only.
 * username is required for new users (users.username is NOT NULL) and
 * email lets SSO auto-link the account on first login. The columns
 * source_name, report_count, closest_existing_user and similarity are
 * review aids that import_masterusers.js ignores.
 *
 * Usage:
 *   node scripts/make_new_users_template.js [output/unmatched_people.csv]
 */

'use strict';

require('dotenv').config();

const fs   = require('fs');
const path = require('path');
const xlsx = require('xlsx');
const mysql = require('mysql2/promise');
const stringSimilarity = require('string-similarity');

const OUTPUT_DIR = path.resolve(__dirname, '../output');

function parseCSV(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  const split = line => {
    const cols = []; let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQ && line[i + 1] === '"') { cur += '"'; i++; } else inQ = !inQ;
      } else if (ch === ',' && !inQ) { cols.push(cur); cur = ''; }
      else cur += ch;
    }
    cols.push(cur);
    return cols;
  };
  const headers = split(lines[0]);
  return lines.slice(1).map(l => {
    const c = split(l);
    return Object.fromEntries(headers.map((h, i) => [h, (c[i] ?? '').trim()]));
  });
}

// Best-effort split; the reviewer corrects anything wrong.
function splitName(raw) {
  // Drop a leading label such as "Medical Student:" (source_name keeps the original).
  let s = raw.replace(/^\s*[A-Za-z][A-Za-z ]*:\s*/, '').replace(/^\s*dr\.?\s+/i, '').replace(/[,\s]+(md|do|phd|mbbs)\.?$/i, '').trim();
  if (s.includes(',')) {
    const [last, first] = s.split(',').map(p => p.trim());
    return { first_name: first || '', last_name: last || '' };
  }
  const parts = s.split(/\s+/);
  if (parts.length === 1) return { first_name: '', last_name: parts[0] };
  return { first_name: parts.slice(0, -1).join(' '), last_name: parts[parts.length - 1] };
}

async function main() {
  const input = path.resolve(process.argv[2] || path.join(OUTPUT_DIR, 'unmatched_people.csv'));
  if (!fs.existsSync(input)) {
    console.error(`[ERROR] Not found: ${input}. Run extract_personnel.js --write first.`);
    process.exit(1);
  }

  // Group by role + name, counting the reports each name appears on.
  const groups = new Map();
  for (const r of parseCSV(input)) {
    const name = (r.name || '').trim();
    const role = (r.role || '').trim().toLowerCase();
    if (!name || (role !== 'attending' && role !== 'trainee')) continue;
    const key = `${role}|${name.toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, { role, name, reports: new Set() });
    groups.get(key).reports.add(r.reportId);
  }

  const conn = await mysql.createConnection({
    host: process.env.AWS_RDS_HOST, user: process.env.AWS_RDS_USER,
    password: process.env.AWS_RDS_PWD, database: process.env.AWS_RDS_DB,
    port: Number(process.env.AWS_RDS_PORT || 3306),
  });
  const [users] = await conn.execute(
    `SELECT user_id, first_name, last_name, role FROM users WHERE role IN ('attending','trainee')`
  );
  await conn.end();

  const out_rows = [];
  for (const g of groups.values()) {
    const pool = users.filter(u => u.role === g.role);
    const labels = pool.map(u => `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim().toLowerCase());
    let closest = '', similarity = '';
    if (labels.length) {
      const { bestMatch, bestMatchIndex } = stringSimilarity.findBestMatch(g.name.toLowerCase(), labels);
      const u = pool[bestMatchIndex];
      closest = `${u.first_name ?? ''} ${u.last_name ?? ''} (user_id ${u.user_id})`.trim();
      similarity = Number(bestMatch.rating.toFixed(2));
    }
    out_rows.push({
      ...splitName(g.name),
      username: '',
      role: g.role,
      pgy: '',
      email: '',
      preferred_name: '',
      source_name: g.name,
      report_count: g.reports.size,
      closest_existing_user: closest,
      similarity,
    });
  }
  // Most-likely misspellings first, so they are reviewed (and deleted) first.
  out_rows.sort((a, b) => (b.similarity || 0) - (a.similarity || 0));

  const header = [
    'first_name', 'last_name', 'username', 'role', 'pgy', 'email', 'preferred_name',
    'source_name', 'report_count', 'closest_existing_user', 'similarity',
  ];
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, xlsx.utils.json_to_sheet(out_rows, { header }), 'new_users');

  if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const out = path.join(OUTPUT_DIR, 'new_users_template.xlsx');
  xlsx.writeFile(wb, out);

  const count = role => out_rows.filter(r => r.role === role).length;
  const likely = out_rows.filter(r => r.similarity !== '' && r.similarity >= 0.8).length;
  console.log(`[DONE] ${out}`);
  console.log(`  Unmatched names : ${out_rows.length}  (${count('attending')} attending, ${count('trainee')} trainee)`);
  console.log(`  Likely misspellings of existing users (similarity >= 0.8): ${likely}`);
  console.log(`  Delete misspelling rows (the resolve-names review matches them to the existing user). For real new users fill username (required),`);
  console.log(`  email (for SSO auto-linking) and pgy (trainees). Leave password out: new accounts are SSO-only.`);
  console.log(`  Then: /import-users output/new_users_template.xlsx`);
}

main().catch(e => { console.error('[FATAL]', e.message); process.exit(1); });
