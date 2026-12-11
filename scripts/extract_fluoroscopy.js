#!/usr/bin/env node
/**
 * scripts/extract_fluoroscopy.js
 *
 * Extracts fluoroscopy time, dose, and CT DLP values from reports.ContentText
 * and writes them to the corresponding columns on the reports table.
 *
 * Fill-only (scripts/lib/fill_only.js): a column is written only when it is
 * empty. A stored value that differs from the newly parsed one is listed in
 * the output and left unchanged, and a value the parser can't find never
 * blanks a stored one.
 *
 * Usage:
 *   node scripts/extract_fluoroscopy.js --dry-run [--limit N] [--report-id ID]
 *   node scripts/extract_fluoroscopy.js --write   [--limit N] [--report-id ID]
 */

'use strict';

require('dotenv').config();

const mysql = require('mysql2/promise');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const { planFill, fillUpdateSql } = require('./lib/fill_only');

const FLUORO_COLS = ['fluoroscopy_time_raw', 'fluoroscopy_time_unit', 'fluoroscopy_time_minutes',
                     'fluoroscopy_dose_raw', 'fluoroscopy_dose_value', 'fluoroscopy_dose_unit'];
const NUMERIC_COLS = new Set(['fluoroscopy_time_minutes', 'fluoroscopy_dose_value']);

function getRdsConfig() {
  const host = process.env.AWS_RDS_HOST, 
        user = process.env.AWS_RDS_USER,
        password = process.env.AWS_RDS_PWD, 
        database = process.env.AWS_RDS_DB,
        port = Number(process.env.AWS_RDS_PORT || 3306);
  if (!host || !user || !password || !database)
    throw new Error('Missing env vars: AWS_RDS_HOST, AWS_RDS_USER, AWS_RDS_PWD, AWS_RDS_DB');
  return { host, user, password, database, port, multipleStatements: false };
}

// ─── Extraction helpers ───────────────────────────────────────────────────────

// Extract a number+unit token from a substring of text starting at a label
function extractRaw(text, label) {
  const idx = text.search(new RegExp(label, 'i'));
  if (idx === -1) return null;
  const slice = text.slice(idx, idx + 50);
  const m = slice.match(/([0-9]+(?:\.[0-9]+)?)\s*([A-Za-zμ%]+)/);
  return m ? m[0].trim() : null;
}

function extractNumber(text, label) {
  const idx = text.search(new RegExp(label, 'i'));
  if (idx === -1) return null;
  const slice = text.slice(idx, idx + 50);
  const m = slice.match(/([0-9]+(?:\.[0-9]+)?)/);
  return m ? parseFloat(m[1]) : null;
}

function extractUnit(raw) {
  if (!raw) return null;
  const m = raw.match(/^[0-9]+(?:\.[0-9]+)?\s*([A-Za-zμ%]+(?:-[A-Za-z]+)?)/);
  return m ? m[1].toLowerCase().trim() : null;
}

// ─── Fluoroscopy time ─────────────────────────────────────────────────────────

function extractFluoroTime(text) {
  if (!/fluoroscopy time/i.test(text)) return { raw: null, unit: null, minutes: null };

  const raw  = extractRaw(text, 'Fluoroscopy time');
  const unit = extractUnit(raw);
  const num  = extractNumber(text, 'Fluoroscopy time');

  let minutes = null;
  if (num !== null && unit) {
    if (['minute','minutes','min','mins'].includes(unit)) minutes = num;
    else if (['second','seconds','sec','secs','s'].includes(unit)) minutes = num / 60;
  }

  return { raw, unit, minutes: minutes !== null ? parseFloat(minutes.toFixed(3)) : null };
}

// ─── Fluoroscopy dose ─────────────────────────────────────────────────────────

function extractFluoroDose(text) {
  if (!/fluoroscopy dose|reference air kerma/i.test(text)) return { raw: null, value: null, unit: null };

  const label = /fluoroscopy dose/i.test(text) ? 'Fluoroscopy dose' : 'Reference air kerma';
  const raw   = extractRaw(text, label);
  const value = extractNumber(text, label);
  const unit  = extractUnit(raw);

  return {
    raw,
    value: value !== null ? parseFloat(value.toFixed(3)) : null,
    unit,
  };
}

// ─── CT DLP dose ──────────────────────────────────────────────────────────────

function extractDlp(text) {
  if (!/\bDLP\b/i.test(text)) return { raw: null, value: null, unit: null };

  const dlpIdx = text.search(/\bDLP\b/i);
  const slice  = text.slice(dlpIdx, dlpIdx + 120);

  // Pattern 1: "DLP dose: 123.45 mGy" or "DLP: 123.45 mGy-cm"
  let m = slice.match(/DLP\s*(?:dose)?\s*[:\s]+([0-9]+(?:\.[0-9]+)?)\s*(mGy(?:-cm)?)/i);

  // Pattern 2: "DLP for this examination was 123.45 mGy-cm"
  if (!m) m = slice.match(/DLP\s+[a-z ]*?\s+([0-9]+(?:\.[0-9]+)?)\s*(mGy(?:-cm)?)/i);

  if (!m) {
    // Fallback: just grab first number after DLP label
    const numM = slice.match(/([0-9]+(?:\.[0-9]+)?)/);
    if (!numM) return { raw: null, value: null, unit: null };
    return {
      raw:   numM[0],
      value: parseFloat(parseFloat(numM[1]).toFixed(4)),
      unit:  'mgy-cm',
    };
  }

  return {
    raw:   m[0].trim(),
    value: parseFloat(parseFloat(m[1]).toFixed(4)),
    unit:  'mgy-cm',
  };
}

// ─── Combined extraction ──────────────────────────────────────────────────────

function extractAll(text) {
  if (!text) return null;

  const hasFluoro = /fluoroscopy time|fluoroscopy dose|reference air kerma/i.test(text);
  const hasDlp    = /\bDLP\b/i.test(text);

  if (!hasFluoro && !hasDlp) return null;

  const time = extractFluoroTime(text);
  let dose   = extractFluoroDose(text);

  // DLP overrides dose fields if present (same precedence as the SQL)
  if (hasDlp) {
    const dlp = extractDlp(text);
    if (dlp.raw) dose = dlp;
  }

  return {
    fluoroscopy_time_raw:     time.raw,
    fluoroscopy_time_unit:    time.unit,
    fluoroscopy_time_minutes: time.minutes,
    fluoroscopy_dose_raw:     dose.raw,
    fluoroscopy_dose_value:   dose.value,
    fluoroscopy_dose_unit:    dose.unit,
  };
}

// ─── Fetch ────────────────────────────────────────────────────────────────────

async function fetchReports(conn, limit, reportId) {
  if (reportId) {
    const [rows] = await conn.execute(
      `SELECT ReportID, ContentText FROM reports
       WHERE ReportID = ? AND ContentText IS NOT NULL`,
      [reportId]
    );
    return rows;
  }
  if (limit > 0) {
    const [rows] = await conn.execute(
      `SELECT ReportID, ContentText FROM reports
       WHERE ContentText IS NOT NULL
         AND (ContentText REGEXP 'Fluoroscopy time'
           OR ContentText REGEXP 'Fluoroscopy dose'
           OR ContentText REGEXP 'Reference air kerma'
           OR ContentText REGEXP 'DLP')
       LIMIT ${Number(limit)}`
    );
    return rows;
  }
  const [rows] = await conn.execute(
    `SELECT ReportID, ContentText FROM reports
     WHERE ContentText IS NOT NULL
       AND (ContentText REGEXP 'Fluoroscopy time'
         OR ContentText REGEXP 'Fluoroscopy dose'
         OR ContentText REGEXP 'Reference air kerma'
         OR ContentText REGEXP 'DLP')`
  );
  return rows;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const argv = yargs(hideBin(process.argv))
    .option('dry-run',   { type: 'boolean', default: false })
    .option('write',     { type: 'boolean', default: false })
    .option('limit',     { type: 'number',  default: 100   })
    .option('report-id', { type: 'string',  default: null  })
    .check(argv => {
      if (!argv['dry-run'] && !argv.write) throw new Error('Pass --dry-run or --write.');
      if (argv['dry-run'] && argv.write)   throw new Error('--dry-run and --write are mutually exclusive.');
      return true;
    }).argv;

  let conn;
  try { conn = await mysql.createConnection(getRdsConfig()); }
  catch(e) { console.error('[FATAL]', e.message); process.exit(1); }

  const reports = await fetchReports(conn, argv['report-id'] ? 0 : argv.limit, argv['report-id']);
  console.log(`[INFO] Processing ${reports.length} report(s)…`);

  const extracted = reports
    .map(r => ({ ReportID: r.ReportID, fields: extractAll(r.ContentText) }))
    .filter(r => r.fields !== null);

  console.log(`[INFO] ${extracted.length} report(s) have extractable values.`);

  // Read-only: what is stored now, for the reports with extracted values.
  const stored = new Map();
  const ids = extracted.map(r => r.ReportID);
  for (let i = 0; i < ids.length; i += 1000) {
    const [rows] = await conn.query(
      `SELECT ReportID, ${FLUORO_COLS.join(', ')} FROM reports WHERE ReportID IN (?)`, [ids.slice(i, i + 1000)]);
    for (const r of rows) stored.set(String(r.ReportID), r);
  }

  const toFill = [], differs = [];
  let unchanged = 0;
  for (const { ReportID, fields } of extracted) {
    const next = Object.fromEntries(FLUORO_COLS.map(c => [c, fields[c] ?? null]));
    const plan = planFill(stored.get(String(ReportID)), next, NUMERIC_COLS);
    if (Object.keys(plan.fill).length) toFill.push({ ReportID, fill: plan.fill });
    else if (!plan.differs.length) unchanged++;
    for (const d of plan.differs) differs.push({ ReportID, ...d });
  }

  const W = 72;
  const summary = (wrote) => {
    console.log('\n' + '═'.repeat(W));
    console.log(wrote != null ? '  FLUOROSCOPY EXTRACTION COMPLETE (fill-only)' : '  DRY-RUN (fill-only)');
    console.log('─'.repeat(W));
    console.log(`  Reports processed                  : ${reports.length}`);
    console.log(`  With extractable values            : ${extracted.length}`);
    console.log(`  ${wrote != null ? 'Filled' : 'Would fill'} (column(s) empty)      : ${wrote ?? toFill.length}`);
    console.log(`  Already the same                   : ${unchanged}`);
    console.log(`  Differs (listed, NOT changed)      : ${differs.length} column(s)`);
    console.log('═'.repeat(W) + '\n');
  };

  if (differs.length) {
    console.log('\n  Stored value differs from the parsed one (left unchanged):');
    for (const d of differs) console.log(`    ReportID ${d.ReportID}  ${d.col}: stored "${d.stored}"  parsed "${d.next}"`);
  }

  // ── Dry-run ────────────────────────────────────────────────────────────────
  if (argv['dry-run']) {
    for (const { ReportID, fill } of toFill)
      console.log(`  would fill ReportID ${ReportID}: ${Object.entries(fill).map(([k, v]) => `${k}=${v}`).join('  ')}`);
    summary(null);
    console.log('  No data was written. Run with --write to commit.\n');
    await conn.end();
    return;
  }

  // ── Write (fill-only; the SQL also re-checks each column is still empty) ──
  let updated = 0, errors = 0;
  const PROGRESS = 100;
  for (let i = 0; i < toFill.length; i++) {
    const { ReportID, fill } = toFill[i];
    const { sql, values } = fillUpdateSql('reports', 'ReportID', fill, NUMERIC_COLS);
    try {
      await conn.execute(sql, [...values, ReportID]);
      updated++;
    } catch(e) {
      errors++;
      console.error(`\n[ERROR] ReportID ${ReportID}: ${e.message}`);
    }
    if ((i + 1) % PROGRESS === 0 || i + 1 === toFill.length)
      process.stdout.write(`  ${i + 1}/${toFill.length} — filled: ${updated}  errors: ${errors}\r`);
  }

  await conn.end();
  console.log('');
  summary(updated);
  if (errors) console.log(`  Errors: ${errors}\n`);
}

if (require.main === module) main().catch(err => { console.error('\n[FATAL]', err.message); process.exit(1); });