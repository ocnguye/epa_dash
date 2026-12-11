#!/usr/bin/env node
/**
 * scripts/sync_report_personnel.js
 *
 * Fills the legacy reports.trainee and reports.attending columns with the
 * resolved user_ids from report_participants (";"-separated). These columns
 * are derived copies; new code reads report_participants.
 *
 * Fill-only by default (scripts/lib/fill_only.js): a column is written only
 * when it is empty. A stored value that differs from report_participants is
 * listed in the output and left unchanged.
 *
 * --correct-differing (explicit opt-in, never used by the import skill):
 * also replace each differing value with the report_participants value. Each
 * correction only applies if the column still holds the exact stale value the
 * script read, and the whole write runs as one transaction.
 *
 * Usage:
 *   node scripts/sync_report_personnel.js --dry-run [--correct-differing]
 *   node scripts/sync_report_personnel.js --write   [--correct-differing]
 */

'use strict';

require('dotenv').config();

const mysql = require('mysql2/promise');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const { planFill, fillUpdateSql } = require('./lib/fill_only');

function getRdsConfig() {
  const host = process.env.AWS_RDS_HOST, user = process.env.AWS_RDS_USER,
        password = process.env.AWS_RDS_PWD, database = process.env.AWS_RDS_DB,
        port = Number(process.env.AWS_RDS_PORT || 3306);
  if (!host || !user || !password || !database)
    throw new Error('Missing env vars: AWS_RDS_HOST, AWS_RDS_USER, AWS_RDS_PWD, AWS_RDS_DB');
  return { host, user, password, database, port, multipleStatements: false };
}

async function main() {
  const argv = yargs(hideBin(process.argv))
    .option('dry-run', { type: 'boolean', default: false })
    .option('write',   { type: 'boolean', default: false })
    .option('correct-differing', { type: 'boolean', default: false })
    .check(argv => {
      if (!argv['dry-run'] && !argv.write) throw new Error('Pass --dry-run or --write.');
      if (argv['dry-run'] && argv.write)   throw new Error('--dry-run and --write are mutually exclusive.');
      return true;
    }).argv;

  let conn;
  try { conn = await mysql.createConnection(getRdsConfig()); }
  catch(e) { console.error('[FATAL]', e.message); process.exit(1); }

  // Fetch all resolved participants grouped by report and role
  const [rows] = await conn.execute(`
    SELECT report_id, role, GROUP_CONCAT(user_id ORDER BY user_id SEPARATOR ';') AS mapped_ids
    FROM report_participants
    WHERE user_id IS NOT NULL
    GROUP BY report_id, role
  `);

  // Pivot into a map: reportId → { attending, trainee }
  const byReport = new Map();
  for (const row of rows) {
    if (!byReport.has(row.report_id)) byReport.set(row.report_id, {});
    byReport.get(row.report_id)[row.role] = row.mapped_ids;
  }

  console.log(`[INFO] ${byReport.size} reports have resolved participants.`);

  // Read-only: what is stored now.
  const [storedRows] = await conn.execute(`SELECT ReportID, attending, trainee FROM reports`);
  const stored = new Map(storedRows.map(r => [String(r.ReportID), r]));

  const toFill = [], differs = [];
  let unchanged = 0;
  for (const [reportId, fields] of byReport) {
    const plan = planFill(stored.get(String(reportId)), { attending: fields.attending ?? null, trainee: fields.trainee ?? null });
    if (Object.keys(plan.fill).length) toFill.push({ reportId, fill: plan.fill });
    else if (!plan.differs.length) unchanged++;
    for (const d of plan.differs) differs.push({ reportId, ...d });
  }

  const correct = argv['correct-differing'];
  const mode = correct ? 'fill + correct differing' : 'fill-only';
  const W = 72;
  const summary = (filled, corrected) => {
    const wrote = filled != null;
    console.log('\n' + '═'.repeat(W));
    console.log(wrote ? `  SYNC COMPLETE (${mode})` : `  DRY-RUN (${mode})`);
    console.log('─'.repeat(W));
    console.log(`  Reports with participants          : ${byReport.size}`);
    console.log(`  ${wrote ? 'Filled' : 'Would fill'} (column was empty)       : ${wrote ? filled : toFill.length}`);
    console.log(`  Already the same                   : ${unchanged}`);
    if (correct)
      console.log(`  ${wrote ? 'Corrected' : 'Would correct'} (differed)         : ${wrote ? corrected : differs.length} column(s)`);
    else
      console.log(`  Differs (listed, NOT changed)      : ${differs.length} column(s)`);
    console.log('═'.repeat(W) + '\n');
  };

  if (differs.length) {
    console.log(correct
      ? '\n  Stored value differs from report_participants (will be CORRECTED):'
      : '\n  Stored value differs from report_participants (left unchanged):');
    for (const d of differs) console.log(`    ReportID ${d.reportId}  ${d.col}: stored "${d.stored}"  computed "${d.next}"`);
  }

  if (argv['dry-run']) {
    for (const t of toFill)
      console.log(`  would fill ReportID ${t.reportId}: ${Object.entries(t.fill).map(([k, v]) => `${k}=${v}`).join('  |  ')}`);
    summary(null, null);
    console.log('  No data was written. Run with --write to commit.\n');
    await conn.end();
    return;
  }

  // Write, as one transaction: any error saves nothing.
  //   fills: the SQL re-checks that each column is still empty;
  //   corrections (--correct-differing only): applied only where the column
  //   still holds the exact stale value read above.
  let filled = 0, corrected = 0, raced = 0;
  try {
    await conn.beginTransaction();
    for (const { reportId, fill } of toFill) {
      const { sql, values } = fillUpdateSql('reports', 'ReportID', fill);
      await conn.execute(sql, [...values, reportId]);
      filled++;
    }
    if (correct) {
      for (const d of differs) {
        if (d.col !== 'attending' && d.col !== 'trainee') throw new Error(`unexpected column ${d.col}`);
        const [res] = await conn.execute(
          `UPDATE reports SET \`${d.col}\` = ? WHERE ReportID = ? AND \`${d.col}\` = ?`,
          [d.next, d.reportId, d.stored]);
        if (res.affectedRows) corrected++; else raced++;
      }
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    await conn.end();
    console.error(`[ERROR] ${e.message}\nNothing was saved (rolled back).`);
    process.exit(1);
  }

  await conn.end();
  summary(filled, corrected);
  if (raced) console.log(`  ${raced} correction(s) skipped: the value had changed since it was read.\n`);
}

main().catch(e => { console.error('[FATAL]', e.message); process.exit(1); });