#!/usr/bin/env node
/**
 * scripts/apply_resolutions.js
 *
 * Applies a reviewed output/resolve_names.xlsx or output/resolve_epas.xlsx
 * (made by propose_resolutions.js). Replaces manual_resolve.js and
 * manual_resolve_epas.js without the keyboard prompts.
 *
 * What gets applied, per row:
 *   AUTO rows                 unless decision is "skip"
 *   REVIEW / MISS rows        only when decision is "accept" or a user_id
 *   DONE rows, "skip", blank  never
 *
 * INSERT ONLY. It never UPDATEs or DELETEs anything:
 *   names: report_participants (report_id, user_id, role, source_text) and,
 *          where save_alias = yes, user_name_aliases (alias, user_id, role)
 *   epas:  epa_scores (report_participant_id, epa_score) and, when you name a
 *          trainee not yet on the report, their report_participants row
 * Rows that already exist are skipped, not changed.
 *
 * Safety checks at apply time (the database may have changed since proposing):
 *   - the user exists and has the role of the report slot (a trainee is never
 *     recorded as an attending or vice versa)
 *   - an EPA is recorded only for a trainee on that report, as one 1-5 score,
 *     and never when the trainee already has a different score on the report
 *   - an alias is saved only if the name can't plausibly be anyone else (any
 *     role), isn't a surname alone, and isn't already an alias for someone else.
 *     A refused alias is a warning; the participant row is still written.
 *
 * --dry-run only reads. --write runs everything in one transaction; if any row
 * has an ERROR (unrecognised decision, role mismatch, ...) nothing is saved.
 *
 * Usage:
 *   node scripts/apply_resolutions.js --dry-run <names|epas> [--file <xlsx>]
 *   node scripts/apply_resolutions.js --write   <names|epas> [--file <xlsx>]
 */

'use strict';

require('dotenv').config();

const path = require('path');
const mysql = require('mysql2/promise');
const M = require('./lib/name_matching');
const IO = require('./lib/resolution_io');

const cell = v => String(v ?? '').trim();

/** What the row asks for: { action: 'apply', id } | { action: 'none', why } | { action: 'error', why } */
function readDecision(row, proposedKey) {
  const d = cell(row.decision).toLowerCase();
  const status = cell(row.status).toUpperCase();
  if (d === 'skip') return { action: 'none', why: 'skip' };
  if (/^\d+$/.test(d)) return { action: 'apply', id: Number(d), by: 'your decision' };
  if (d === 'accept') {
    const p = cell(row[proposedKey]);
    return /^\d+$/.test(p) ? { action: 'apply', id: Number(p), by: 'accepted proposal', proposed: true }
      : { action: 'error', why: '"accept" but there is no proposal on this row' };
  }
  if (d !== '') return { action: 'error', why: `unrecognised decision "${row.decision}" (use blank, accept, skip or a user_id)` };
  if (status === 'AUTO') {
    const p = cell(row[proposedKey]);
    return /^\d+$/.test(p) ? { action: 'apply', id: Number(p), by: 'AUTO', proposed: true }
      : { action: 'error', why: 'AUTO row without a proposal' };
  }
  if (status === 'DONE') return { action: 'none', why: 'done' };
  return { action: 'none', why: 'undecided' };
}

// ─── Names ────────────────────────────────────────────────────────────────────

async function planNames(conn, rows) {
  const [users] = await conn.execute(`SELECT user_id, first_name, last_name, preferred_name, role, pgy, pgy_note, username, email FROM users`);
  const byId = new Map(users.map(u => [u.user_id, u]));
  const [aliasRows] = await conn.execute(`SELECT alias, user_id, role FROM user_name_aliases`);
  const reportIds = rows.map(r => cell(r.report_id)).filter(Boolean);
  const reports = new Set((await IO.selectIn(conn, `SELECT ReportID FROM reports WHERE ReportID IN (?)`, reportIds)).map(r => String(r.ReportID)));
  const parts = new Set((await IO.selectIn(conn, `SELECT report_id, role, user_id FROM report_participants WHERE report_id IN (?)`, reportIds))
    .map(p => `${p.report_id}|${p.role}|${p.user_id}`));

  const plan = { participants: [], aliases: [], skipped: [], errors: [], warnings: [], undecided: 0 };
  const plannedAlias = new Set();
  for (const row of rows) {
    const where = `row ${row._row} (report ${cell(row.report_id)}, ${cell(row.role)} "${cell(row.source_name)}")`;
    const dec = readDecision(row, 'proposed_user_id');
    if (dec.action === 'error') { plan.errors.push(`${where}: ${dec.why}`); continue; }
    if (dec.action === 'none') { if (dec.why === 'undecided') plan.undecided++; continue; }

    const role = cell(row.role).toLowerCase();
    const reportId = cell(row.report_id);
    const u = byId.get(dec.id);
    if (role !== 'attending' && role !== 'trainee') { plan.errors.push(`${where}: role must be attending or trainee`); continue; }
    if (!u) { plan.errors.push(`${where}: user_id ${dec.id} does not exist`); continue; }
    if (u.role !== role) { plan.errors.push(`${where}: ${M.describeUser(u)} is not ${role === "attending" ? "an" : "a"} ${role}`); continue; }
    if (!reports.has(reportId)) { plan.errors.push(`${where}: report ${reportId} is not in the database`); continue; }

    const pk = `${reportId}|${role}|${u.user_id}`;
    if (parts.has(pk)) plan.skipped.push(`${where}: ${M.describeUser(u)} already on the report`);
    else {
      parts.add(pk);
      plan.participants.push({ reportId, role, userId: u.user_id, sourceText: cell(row.source_name), label: `${where} -> ${M.describeUser(u)} [${dec.by}]` });
    }

    if (cell(row.save_alias).toLowerCase() === 'yes') {
      const alias = cell(row.source_name).toLowerCase();
      const ak = `${role}|${alias}|${u.user_id}`;
      if (plannedAlias.has(ak)) continue;
      const { tokens, matches } = M.plausibleUsers(cell(row.source_name), users);
      // The same person's profile in the other role (shared email/username) doesn't block the alias.
      const others = matches.filter(m => m.user.user_id !== u.user_id && !M.samePerson(u, m.user));
      const taken = aliasRows.filter(a => a.role === role && a.alias.trim().toLowerCase() === alias);
      if (tokens.length < 2) plan.warnings.push(`${where}: alias not saved: a surname alone can't be an alias`);
      else if (others.length) plan.warnings.push(`${where}: alias not saved: "${cell(row.source_name)}" could also be ${others.slice(0, 3).map(m => M.describeUser(m.user)).join(', ')}`);
      else if (taken.some(a => a.user_id !== u.user_id)) plan.warnings.push(`${where}: alias not saved: already an alias for another user`);
      else if (taken.some(a => a.user_id === u.user_id)) { /* already saved */ }
      else { plannedAlias.add(ak); plan.aliases.push({ alias, role, userId: u.user_id, label: `"${alias}" -> ${M.describeUser(u)}` }); }
    }
  }
  return plan;
}

async function writeNames(conn, plan) {
  for (const p of plan.participants)
    await conn.execute(`INSERT INTO report_participants (report_id, user_id, role, source_text) VALUES (?, ?, ?, ?)`,
      [p.reportId, p.userId, p.role, p.sourceText]);
  for (const a of plan.aliases)
    await conn.execute(`INSERT INTO user_name_aliases (alias, user_id, role) VALUES (?, ?, ?)`, [a.alias, a.userId, a.role]);
}

// ─── EPAs ─────────────────────────────────────────────────────────────────────

async function planEpas(conn, rows) {
  const reportIds = rows.map(r => cell(r.report_id)).filter(Boolean);
  const [users] = await conn.execute(`SELECT user_id, first_name, last_name, preferred_name, role, pgy, pgy_note, username, email FROM users`);
  const byId = new Map(users.map(u => [u.user_id, u]));
  const parts = await IO.selectIn(conn, `SELECT id, report_id, user_id, role FROM report_participants WHERE report_id IN (?) AND role = 'trainee'`, reportIds);
  const partById = new Map(parts.map(p => [String(p.id), p]));
  const partByKey = new Map(parts.map(p => [`${p.report_id}|${p.user_id}`, p]));
  const scores = new Map();
  for (const s of await IO.selectIn(conn, `SELECT report_participant_id, epa_score FROM epa_scores WHERE report_participant_id IN (?)`, parts.map(p => p.id))) {
    const k = String(s.report_participant_id);
    if (!scores.has(k)) scores.set(k, new Set());
    scores.get(k).add(Number(s.epa_score));
  }

  const plan = { participants: [], scores: [], skipped: [], errors: [], warnings: [], undecided: 0 };
  const newPart = new Map();      // `${report}|${user}` -> planned participant
  const plannedScore = new Map(); // participant key -> score
  for (const row of rows) {
    const reportId = cell(row.report_id);
    const where = `row ${row._row} (report ${reportId}, "${cell(row.raw_name)}")`;
    const status = cell(row.status).toUpperCase();
    const d = cell(row.decision).toLowerCase();
    let dec;
    if (/^\d+$/.test(d)) dec = { action: 'apply', userId: Number(d), by: 'your decision' };
    else {
      dec = readDecision(row, 'proposed_participant_id');
      if (dec.action === 'apply') dec = { action: 'apply', participantId: dec.id, by: dec.by };
    }
    if (dec.action === 'error') { plan.errors.push(`${where}: ${dec.why}`); continue; }
    if (dec.action === 'none') { if (dec.why === 'undecided') plan.undecided++; continue; }
    if (status === 'DONE' && !d) continue;

    const score = Number(cell(row.score_to_record));
    if (!Number.isInteger(score) || score < 1 || score > 5) { plan.errors.push(`${where}: score_to_record must be one score 1-5`); continue; }

    let target, label;
    if (dec.participantId != null) {
      const p = partById.get(String(dec.participantId));
      if (!p || String(p.report_id) !== reportId) { plan.errors.push(`${where}: participant ${dec.participantId} is not a trainee on this report`); continue; }
      target = { key: String(p.id), id: p.id };
      label = M.describeUser(byId.get(p.user_id) || { user_id: p.user_id, role: 'trainee' });
    } else {
      const u = byId.get(dec.userId);
      if (!u) { plan.errors.push(`${where}: user_id ${dec.userId} does not exist`); continue; }
      if (u.role !== 'trainee') { plan.errors.push(`${where}: ${M.describeUser(u)} is not a trainee`); continue; }
      label = M.describeUser(u);
      const p = partByKey.get(`${reportId}|${u.user_id}`);
      if (p) target = { key: String(p.id), id: p.id };
      else {
        const k = `${reportId}|${u.user_id}`;
        if (!newPart.has(k)) {
          const np = { reportId, userId: u.user_id, sourceText: cell(row.raw_name) || null, label: `${where}: add ${label} to the report` };
          newPart.set(k, np); plan.participants.push(np);
        }
        target = { key: `new:${k}`, newKey: k };
      }
    }

    const existing = scores.get(target.key) || new Set();
    const planned = plannedScore.get(target.key);
    if (existing.has(score) || planned === score) { plan.skipped.push(`${where}: ${label} already has score ${score}`); continue; }
    if (existing.size || planned != null) {
      plan.errors.push(`${where}: ${label} already has score ${[...existing, planned].filter(x => x != null).join('/')} on this report (one score per report)`);
      continue;
    }
    plannedScore.set(target.key, score);
    plan.scores.push({ target, score, label: `${where} -> ${label}: EPA ${score} [${dec.by}]` });
  }
  return { plan, newPart };
}

async function writeEpas(conn, plan, newPart) {
  const ids = new Map();
  for (const [k, np] of newPart) {
    const [res] = await conn.execute(`INSERT INTO report_participants (report_id, user_id, role, source_text) VALUES (?, ?, 'trainee', ?)`,
      [np.reportId, np.userId, np.sourceText]);
    ids.set(k, res.insertId);
  }
  for (const s of plan.scores) {
    const pid = s.target.id ?? ids.get(s.target.newKey);
    await conn.execute(`INSERT INTO epa_scores (report_participant_id, epa_score) VALUES (?, ?)`, [pid, s.score]);
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function printPlan(kind, plan, write) {
  const list = (title, items, fmt = x => x) => {
    if (!items.length) return;
    console.log(`\n${title} (${items.length}):`);
    for (const i of items) console.log(`  ${fmt(i)}`);
  };
  list(write ? 'Participants inserted' : 'Participants to insert', plan.participants, p => p.label);
  if (kind === 'names') list(write ? 'Aliases saved' : 'Aliases to save', plan.aliases, a => a.label);
  else list(write ? 'EPA scores inserted' : 'EPA scores to insert', plan.scores, s => s.label);
  list('Already in the database (skipped)', plan.skipped);
  list('Warnings', plan.warnings);
  list('ERRORS (fix in the sheet; with --write nothing is saved while any remain)', plan.errors);
  console.log(`\nSUMMARY  participants ${plan.participants.length}` +
    (kind === 'names' ? `  aliases ${plan.aliases.length}` : `  scores ${plan.scores.length}`) +
    `  skipped ${plan.skipped.length}  warnings ${plan.warnings.length}  errors ${plan.errors.length}` +
    `  left for review (not written) ${plan.undecided}`);
}

async function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const dry = args.includes('--dry-run');
  const kind = args.find(a => a === 'names' || a === 'epas');
  const fi = args.indexOf('--file');
  if (write === dry || !kind) {
    console.error('Usage: node scripts/apply_resolutions.js <--dry-run|--write> <names|epas> [--file <xlsx>]');
    process.exit(1);
  }
  const file = path.resolve(fi >= 0 ? args[fi + 1] : IO.REVIEW_FILES[kind]);
  const rows = IO.readReviewSheet(file, kind);

  const conn = await mysql.createConnection(IO.getRdsConfig());
  try {
    let plan, newPart;
    if (kind === 'names') plan = await planNames(conn, rows);
    else ({ plan, newPart } = await planEpas(conn, rows));

    if (!write) {
      printPlan(kind, plan, false);
      console.log('\nDry run: nothing was written.');
      return;
    }
    if (plan.errors.length) {
      printPlan(kind, plan, false);
      console.log('\nNOT WRITTEN: fix the errors above first. Nothing was saved.');
      process.exitCode = 1;
      return;
    }
    if (!plan.participants.length && !(plan.aliases || []).length && !(plan.scores || []).length) {
      printPlan(kind, plan, false);
      console.log('\nNothing to write.');
      return;
    }
    await conn.beginTransaction();
    try {
      if (kind === 'names') await writeNames(conn, plan);
      else await writeEpas(conn, plan, newPart);
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw new Error(`write failed and was rolled back; nothing was saved: ${e.message}`);
    }
    printPlan(kind, plan, true);
    console.log('\nWritten (one transaction). Nothing was updated or deleted.');
  } finally {
    await conn.end();
  }
}

main().catch(e => { console.error('[FATAL]', e.message); process.exit(1); });
