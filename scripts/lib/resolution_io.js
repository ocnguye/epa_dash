'use strict';
/**
 * scripts/lib/resolution_io.js
 * File and connection helpers for propose_resolutions.js / apply_resolutions.js.
 */

const fs = require('fs');
const path = require('path');
const xlsx = require('xlsx');

const OUTPUT_DIR = path.resolve(__dirname, '../../output');
const REVIEW_FILES = {
  names: path.join(OUTPUT_DIR, 'resolve_names.xlsx'),
  epas: path.join(OUTPUT_DIR, 'resolve_epas.xlsx'),
};

function getRdsConfig() {
  const host = process.env.AWS_RDS_HOST, user = process.env.AWS_RDS_USER,
        password = process.env.AWS_RDS_PWD, database = process.env.AWS_RDS_DB,
        port = Number(process.env.AWS_RDS_PORT || 3306);
  if (!host || !user || !password || !database)
    throw new Error('Missing env vars: AWS_RDS_HOST, AWS_RDS_USER, AWS_RDS_PWD, AWS_RDS_DB');
  return { host, user, password, database, port, multipleStatements: false };
}

function parseCSV(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(l => l.trim() !== '');
  if (!lines.length) return { headers: [], rows: [] };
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
  const headers = split(lines[0]).map(h => h.trim());
  const rows = lines.slice(1).map(l => {
    const c = split(l);
    return Object.fromEntries(headers.map((h, i) => [h, (c[i] ?? '').trim()]));
  });
  return { headers, rows };
}

/** Write a review workbook; an existing one is moved to output/archive/ first. */
function writeReviewWorkbook(filePath, sheets) {
  if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  let archived = null;
  if (fs.existsSync(filePath)) {
    const dir = path.join(OUTPUT_DIR, 'archive');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    archived = path.join(dir, `${path.basename(filePath, '.xlsx')}-${stamp}.xlsx`);
    fs.renameSync(filePath, archived);
  }
  const wb = xlsx.utils.book_new();
  for (const { name, rows, header, widths } of sheets) {
    const ws = xlsx.utils.json_to_sheet(rows, { header });
    if (widths) ws['!cols'] = widths.map(w => ({ wch: w }));
    xlsx.utils.book_append_sheet(wb, ws, name);
  }
  xlsx.writeFile(wb, filePath);
  return archived;
}

function readReviewSheet(filePath, sheetName) {
  if (!fs.existsSync(filePath)) throw new Error(`Not found: ${filePath}. Run propose_resolutions.js first.`);
  const wb = xlsx.readFile(filePath);
  const ws = wb.Sheets[sheetName];
  if (!ws) throw new Error(`Sheet "${sheetName}" not found in ${filePath}`);
  // +2: header row, 1-based rows. Matches what the user sees in Excel.
  return xlsx.utils.sheet_to_json(ws, { defval: '' }).map((r, i) => ({ ...r, _row: i + 2 }));
}

/** Run a SELECT ... IN (?) over many ids in chunks. */
async function selectIn(conn, sqlWithIn, ids, extraParams = []) {
  const out = [];
  const uniq = [...new Set(ids.map(String))];
  for (let i = 0; i < uniq.length; i += 500) {
    const chunk = uniq.slice(i, i + 500);
    const [rows] = await conn.execute(sqlWithIn.replace('(?)', `(${chunk.map(() => '?').join(', ')})`), [...chunk, ...extraParams]);
    out.push(...rows);
  }
  return out;
}

module.exports = { OUTPUT_DIR, REVIEW_FILES, getRdsConfig, parseCSV, writeReviewWorkbook, readReviewSheet, selectIn };
