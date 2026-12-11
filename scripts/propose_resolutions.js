#!/usr/bin/env node
/**
 * scripts/propose_resolutions.js
 *
 * READ-ONLY. Replaces the decision-making of manual_resolve.js /
 * manual_resolve_epas.js with a review spreadsheet. Every unmatched item gets
 * a proposal and a status:
 *
 *   AUTO   - one clear answer; applied by apply_resolutions.js unless you
 *            type "skip" in its decision cell
 *   REVIEW - more than one possible person, a role/PGY conflict, or a weak
 *            match: never applied unless you fill in its decision
 *   MISS   - nothing to propose (likely a new user or not a person): never
 *            applied unless you fill in its decision
 *   DONE   - already resolved in the database: nothing to do
 *
 * Names (from output/unmatched_people.csv, written by extract_personnel.js):
 *   AUTO only when exactly one attending/trainee in the database plausibly
 *   matches, it is in the same role as the report slot, and the match is
 *   strong (exact after normalizing, a nickname, or a close misspelling), or
 *   when the name is a saved alias for exactly one user. A surname alone, the
 *   same name in both roles, or several same-role candidates (e.g. two PGYs)
 *   are always REVIEW: they need investigation. Exception: a match in the
 *   other role that is the same person (a profile sharing the candidate's
 *   email or username, e.g. a former trainee now an attending) is not a
 *   conflict; the slot's role picks the profile.
 *
 * EPAs (from output/unmatched_epas.csv, written by extract_epas.js):
 *   multiple_scores rows (one trainee, several different scores in the text)
 *   and conflicts_existing rows (text differs from the recorded score) are
 *   always REVIEW; a conflict can't be applied (insert-only). unlabeled_score
 *   rows (a score after a name with no "EPA" label) are proposed like
 *   no_participant_match rows but are REVIEW, never AUTO.
 *   no_participant_match rows:
 *   AUTO only when the score's name strongly matches exactly one trainee on
 *   that report, or the name is blank and the report has exactly one trainee,
 *   and that trainee has no score on the report yet. no_score rows (NR/blank)
 *   are counted, not listed: there is no score to record.
 *
 * Output (an existing file is moved to output/archive/ first):
 *   output/resolve_names.xlsx   or   output/resolve_epas.xlsx
 *
 * Usage:
 *   node scripts/propose_resolutions.js names [--input output/unmatched_people.csv]
 *   node scripts/propose_resolutions.js epas  [--input output/unmatched_epas.csv]
 */

'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const M = require('./lib/name_matching');
const IO = require('./lib/resolution_io');

const STATUS_ORDER = { REVIEW: 0, MISS: 1, AUTO: 2, DONE: 3 };
const fmtDate = d => (d instanceof Date && !isNaN(d) ? d.toISOString().slice(0, 10) : (d ? String(d).slice(0, 10) : ''));

async function loadUsers(conn) {
  const [users] = await conn.execute(
    `SELECT user_id, first_name, last_name, preferred_name, role, pgy, pgy_note, username, email FROM users`
  );
  return users;
}

async function reportContext(conn, reportIds) {
  const dates = new Map();
  for (const r of await IO.selectIn(conn, `SELECT ReportID, CreateDate FROM reports WHERE ReportID IN (?)`, reportIds))
    dates.set(String(r.ReportID), fmtDate(r.CreateDate));
  const parts = await IO.selectIn(conn,
    `SELECT rp.id, rp.report_id, rp.role, rp.user_id, rp.source_text,
            u.first_name, u.last_name, u.preferred_name, u.pgy, u.pgy_note, u.role AS user_role
       FROM report_participants rp LEFT JOIN users u ON u.user_id = rp.user_id
      WHERE rp.report_id IN (?)`, reportIds);
  const byReport = new Map();
  for (const p of parts) {
    const k = String(p.report_id);
    if (!byReport.has(k)) byReport.set(k, []);
    byReport.get(k).push(p);
  }
  return { dates, byReport };
}

const personLabel = p => M.describeUser({ ...p, role: p.user_role || p.role });

// ─── Names ────────────────────────────────────────────────────────────────────

async function proposeNames(conn, inputPath) {
  const { headers, rows } = IO.parseCSV(inputPath);
  for (const h of ['reportId', 'role', 'name'])
    if (!headers.includes(h)) throw new Error(`${inputPath} has no "${h}" column; expected the file extract_personnel.js writes.`);

  const users = await loadUsers(conn);
  const byId = new Map(users.map(u => [u.user_id, u]));
  const [aliasRows] = await conn.execute(`SELECT alias, user_id, role FROM user_name_aliases`);
  const aliases = new Map();
  for (const a of aliasRows) {
    const k = `${a.role}|${a.alias.trim().toLowerCase()}`;
    if (!aliases.has(k)) aliases.set(k, new Set());
    aliases.get(k).add(a.user_id);
  }
  const { dates, byReport } = await reportContext(conn, rows.map(r => r.reportId));

  const out = [];
  const seen = new Set();
  for (const r of rows) {
    const role = (r.role || '').toLowerCase();
    const name = r.name || '';
    const key = `${r.reportId}|${role}|${name.toLowerCase()}`;
    if (seen.has(key) || (role !== 'attending' && role !== 'trainee')) continue;
    seen.add(key);

    const parts = byReport.get(String(r.reportId)) || [];
    const attendingsOnReport = parts.filter(p => p.role === 'attending' && p.user_id).map(personLabel).join('; ');
    const row = {
      status: '', report_id: r.reportId, report_date: dates.get(String(r.reportId)) || '', role, source_name: name,
      proposed_user_id: '', proposed_user: '', reason: '', other_candidates: '',
      attendings_on_report: attendingsOnReport, decision: '', save_alias: '',
    };
    const already = uid => parts.some(p => p.role === role && p.user_id === uid);

    // Already resolved for this report (same source text in this role)?
    const sameText = parts.find(p => p.role === role && p.user_id && (p.source_text || '').trim().toLowerCase() === name.trim().toLowerCase());
    if (sameText) {
      Object.assign(row, { status: 'DONE', proposed_user_id: sameText.user_id, proposed_user: personLabel(sameText), reason: 'already resolved on this report' });
      out.push(row); continue;
    }

    // Saved alias.
    const aliasIds = [...(aliases.get(`${role}|${name.trim().toLowerCase()}`) || [])];
    if (aliasIds.length === 1 && byId.has(aliasIds[0])) {
      const u = byId.get(aliasIds[0]);
      Object.assign(row, already(u.user_id)
        ? { status: 'DONE', proposed_user_id: u.user_id, proposed_user: M.describeUser(u), reason: 'already on this report' }
        : { status: 'AUTO', proposed_user_id: u.user_id, proposed_user: M.describeUser(u), reason: 'saved alias for this user' });
      out.push(row); continue;
    }
    if (aliasIds.length > 1) {
      Object.assign(row, {
        status: 'REVIEW', reason: `saved alias points to ${aliasIds.length} different ${role}s: check which one`,
        other_candidates: aliasIds.map(id => byId.get(id)).filter(Boolean).map(M.describeUser).join('; '),
      });
      out.push(row); continue;
    }

    // Not a person / labeled non-resident.
    const label = M.labelOf(name);
    if (M.isNonPerson(name)) {
      Object.assign(row, { status: 'MISS', reason: 'not a person\'s name' });
      out.push(row); continue;
    }

    const { tokens, matches } = M.plausibleUsers(name, users);
    const same = matches.filter(m => m.user.role === role);
    const best = same[0];
    // The other-role profile of the same person (shared email/username) is not a
    // conflict: the slot's role picks the profile. Anyone else in the other role is.
    const sameSelf = matches.filter(m => m.user.role !== role && best && M.samePerson(best.user, m.user));
    const other = matches.filter(m => m.user.role !== role && !sameSelf.includes(m));
    row.other_candidates = matches.slice(0, 6).map(m => M.describeMatch(m) + (sameSelf.includes(m) ? ' (same person, other role)' : '')).join('; ');
    if (best) { row.proposed_user_id = best.user.user_id; row.proposed_user = M.describeUser(best.user); }

    if (label) {
      row.status = 'MISS';
      row.reason = `labeled "${label}": probably not a resident/attending; create a user only if they should have one`;
    } else if (tokens.length === 1) {
      row.status = matches.length ? 'REVIEW' : 'MISS';
      row.reason = matches.length
        ? `surname only: ${matches.length} ${matches.length === 1 ? 'person has' : 'people have'} this surname; check role, PGY and report date`
        : 'surname only, and no user has it';
      if (!matches.length) { row.proposed_user_id = ''; row.proposed_user = ''; }
    } else if (!matches.length) {
      row.status = 'MISS';
      row.reason = 'no user matches: probably a new user (see new_users_template.xlsx)';
    } else if (same.length === 1 && other.length === 0 && M.isStrong(best)) {
      if (already(best.user.user_id)) {
        row.status = 'DONE'; row.reason = 'this user is already on the report';
      } else {
        row.status = 'AUTO';
        row.reason = best.cls === 'exact' ? 'same name (spacing/punctuation/middle name differ)'
          : best.cls === 'nickname' ? 'same surname; first name is a nickname/short form'
          : `close spelling (similarity ${best.score.toFixed(2)})`;
        if (sameSelf.length) row.reason += `; this person's ${sameSelf[0].user.role} profile also matches, and the ${role} slot picks this one`;
        row.save_alias = 'yes';
      }
    } else {
      row.status = 'REVIEW';
      const roles = [...new Set(matches.map(m => m.user.role))];
      if (same.length && other.length) row.reason = `matches people in both roles (${roles.join(' and ')}): investigate which person this is`;
      else if (!same.length) row.reason = `no ${role} matches, but ${other.length} ${other[0].user.role}(s) do: investigate the role`;
      else if (same.length > 1) row.reason = `${same.length} possible ${role}s: investigate (PGY, report date, attendings)`;
      else row.reason = `weak match (${best.cls}${best.cls === 'fuzzy' ? ' ' + best.score.toFixed(2) : ''}): confirm`;
    }
    out.push(row);
  }
  out.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.role.localeCompare(b.role) ||
    a.source_name.localeCompare(b.source_name) || String(a.report_id).localeCompare(String(b.report_id)));
  return out;
}

// ─── EPAs ─────────────────────────────────────────────────────────────────────

async function proposeEpas(conn, inputPath) {
  const { headers, rows } = IO.parseCSV(inputPath);
  for (const h of ['reportId', 'reason', 'rawName', 'epas'])
    if (!headers.includes(h)) throw new Error(`${inputPath} has no "${h}" column; expected the file extract_epas.js writes (extract_personnel.js writes a different file with the same name; run extract_epas.js first).`);

  const noScore = rows.filter(r => r.reason === 'no_score').length;
  const REVIEW_REASONS = ['no_participant_match', 'multiple_scores', 'conflicts_existing', 'unlabeled_score'];
  const todo = rows.filter(r => REVIEW_REASONS.includes(r.reason));
  const { dates, byReport } = await reportContext(conn, todo.map(r => r.reportId));
  const partIds = [...byReport.values()].flat().filter(p => p.role === 'trainee').map(p => p.id);
  const scores = new Map();
  for (const s of await IO.selectIn(conn, `SELECT report_participant_id, epa_score FROM epa_scores WHERE report_participant_id IN (?)`, partIds)) {
    const k = String(s.report_participant_id);
    if (!scores.has(k)) scores.set(k, []);
    scores.get(k).push(s.epa_score);
  }

  const out = [];
  for (const r of todo) {
    const trainees = (byReport.get(String(r.reportId)) || []).filter(p => p.role === 'trainee' && p.user_id);
    const vals = [...new Set(String(r.epas || '').split(/[|,;/& ]+/).map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 5))];
    const raw = (r.rawName || '').trim();
    const row = {
      status: '', report_id: r.reportId, report_date: dates.get(String(r.reportId)) || '', raw_name: raw,
      scores_found: vals.join(', '), score_to_record: vals.length === 1 ? vals[0] : '',
      proposed_participant_id: '', proposed_trainee: '', reason: '',
      trainees_on_report: trainees.map(p => `${personLabel(p)} participant ${p.id}${scores.get(String(p.id)) ? ` (score ${scores.get(String(p.id)).join('/')})` : ''}`).join('; '),
      decision: '',
    };
    const propose = (p, status, reason) => {
      const existing = scores.get(String(p.id)) || [];
      Object.assign(row, { proposed_participant_id: p.id, proposed_trainee: personLabel(p) });
      if (existing.includes(row.score_to_record)) Object.assign(row, { status: 'DONE', reason: 'this trainee already has this score on the report' });
      else if (existing.length) Object.assign(row, { status: 'REVIEW', reason: `${reason}, but this trainee already has score ${existing.join('/')} on the report (one score per report)` });
      else Object.assign(row, { status, reason });
    };

    const known = r.participantId ? trainees.find(p => String(p.id) === String(r.participantId)) : null;
    const recorded = known ? (scores.get(String(known.id)) || []) : [];
    if (known) Object.assign(row, { proposed_participant_id: known.id, proposed_trainee: personLabel(known) });

    if (r.reason === 'conflicts_existing') {
      // Never applied: the apply step is insert-only and refuses a second score.
      Object.assign(row, recorded.length === 1 && vals.length === 1 && recorded.includes(vals[0])
        ? { status: 'DONE', reason: 'the recorded score now matches the text' }
        : { status: 'REVIEW', score_to_record: '',
            reason: `the text gives ${vals.join(', ')}, but ${recorded.length ? recorded.join('/') : r.existing} is already recorded for this trainee. ` +
              'Not changeable here (insert-only): check the report and correct the recorded score by hand if it is wrong; otherwise skip' });
    } else if (r.reason === 'multiple_scores') {
      Object.assign(row, { status: 'REVIEW', score_to_record: '',
        reason: `the text gives this trainee ${vals.length} different scores (${vals.join(', ')}` +
          `${r.rawName ? `; written as "${r.rawName}"` : ''}): check whether a score belongs to another trainee, then set score_to_record` +
          (recorded.length ? `. Note: ${recorded.join('/')} is already recorded, so applying will be refused` : '') });
    } else if (!vals.length) {
      Object.assign(row, { status: 'MISS', reason: 'no valid 1-5 score in the extracted text' });
    } else if (!trainees.length) {
      Object.assign(row, { status: 'MISS', reason: 'no trainee is resolved on this report yet: resolve names first, then re-run extract_epas' });
    } else if (vals.length > 1) {
      if (trainees.length === 1) Object.assign(row, { proposed_participant_id: trainees[0].id, proposed_trainee: personLabel(trainees[0]) });
      Object.assign(row, { status: 'REVIEW', reason: `more than one score (${vals.join(', ')}): set score_to_record to the right one` });
    } else if (!raw || /^\(continued\)$/i.test(raw)) {
      if (trainees.length === 1) propose(trainees[0], 'AUTO', 'no name next to the score; the report has one trainee');
      else Object.assign(row, { status: 'REVIEW', reason: `no name next to the score and ${trainees.length} trainees on the report` });
    } else {
      const tokens = M.nameTokens(raw);
      const ms = trainees.map(p => ({ p, m: M.classify(tokens, p) })).filter(x => x.m)
        .sort((a, b) => M.RANK[b.m.cls] - M.RANK[a.m.cls] || b.m.score - a.m.score);
      if (ms.length === 1 && M.isStrong(ms[0].m)) {
        propose(ms[0].p, 'AUTO', `name matches this trainee (${ms[0].m.cls})`);
      } else if (ms.length >= 1) {
        Object.assign(row, { proposed_participant_id: ms[0].p.id, proposed_trainee: personLabel(ms[0].p) });
        Object.assign(row, { status: 'REVIEW', reason: ms.length > 1 ? `name could be ${ms.length} trainees on this report` : `weak name match (${ms[0].m.cls}): confirm` });
      } else if (trainees.length === 1) {
        Object.assign(row, { proposed_participant_id: trainees[0].id, proposed_trainee: personLabel(trainees[0]) });
        Object.assign(row, { status: 'REVIEW', reason: 'name doesn\'t match the only trainee on the report: another trainee may be missing from it' });
      } else {
        Object.assign(row, { status: 'MISS', reason: 'name matches no trainee on this report: they may need resolving or creating first' });
      }
    }
    // A score written without an "EPA" label is a guess that the number is
    // the EPA: propose it, but never apply it without the user's decision.
    if (r.reason === 'unlabeled_score' && row.status !== 'DONE') {
      if (row.status === 'AUTO') row.status = 'REVIEW';
      row.reason = `score written with no "EPA" label ("${raw} ${vals.join(', ')}"): confirm the number is the EPA. ${row.reason}`;
    }
    out.push(row);
  }
  out.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || String(a.report_id).localeCompare(String(b.report_id)));
  return { out, noScore };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

const HOW_TO = kind => [
  { field: 'status', meaning: 'AUTO = applied unless decision is "skip". REVIEW / MISS = never applied unless you fill in decision. DONE = nothing to do.' },
  { field: 'decision', meaning: kind === 'names'
      ? 'blank = default (AUTO applies, others wait); "accept" = use proposed_user_id; a number = that user_id; "skip" = do not apply'
      : 'blank = default (AUTO applies, others wait); "accept" = use proposed_participant_id; a number = the trainee\'s user_id; "skip" = do not apply' },
  ...(kind === 'names'
    ? [{ field: 'save_alias', meaning: '"yes" = also remember this spelling for this user, so future imports match it. Use for misspellings and nicknames only; refused automatically if the name could be someone else.' }]
    : [{ field: 'score_to_record', meaning: 'the single 1-5 score that will be recorded; edit it when more than one score was found' }]),
  { field: 'other columns', meaning: 'evidence for your review; they are not written anywhere' },
  { field: 'next step', meaning: `node scripts/apply_resolutions.js --dry-run ${kind}   (then --write ${kind} after review)` },
];

async function main() {
  const args = process.argv.slice(2);
  const kind = args.find(a => a === 'names' || a === 'epas');
  const ii = args.indexOf('--input');
  if (!kind) {
    console.error('Usage: node scripts/propose_resolutions.js <names|epas> [--input <csv>]');
    process.exit(1);
  }
  const input = path.resolve(ii >= 0 ? args[ii + 1] : path.join(IO.OUTPUT_DIR, kind === 'names' ? 'unmatched_people.csv' : 'unmatched_epas.csv'));
  if (!fs.existsSync(input)) throw new Error(`Not found: ${input}`);

  const conn = await mysql.createConnection(IO.getRdsConfig());
  try {
    let rows, header, extra = '';
    if (kind === 'names') {
      rows = await proposeNames(conn, input);
      header = ['status', 'report_id', 'report_date', 'role', 'source_name', 'proposed_user_id', 'proposed_user', 'reason',
        'decision', 'save_alias', 'other_candidates', 'attendings_on_report'];
    } else {
      const res = await proposeEpas(conn, input);
      rows = res.out;
      extra = `  no_score (NR/blank) rows: ${res.noScore}  (not listed: nothing to record)\n`;
      header = ['status', 'report_id', 'report_date', 'raw_name', 'scores_found', 'score_to_record', 'proposed_participant_id',
        'proposed_trainee', 'reason', 'decision', 'trainees_on_report'];
    }
    const file = IO.REVIEW_FILES[kind];
    const archived = IO.writeReviewWorkbook(file, [
      { name: kind, rows, header, widths: header.map(h => (/reason|candidates|report$|proposed_(user|trainee)$|attendings/.test(h) ? 45 : 14)) },
      { name: 'how_to', rows: HOW_TO(kind), header: ['field', 'meaning'], widths: [16, 120] },
    ]);
    const count = s => rows.filter(r => r.status === s).length;
    console.log(`[DONE] ${file}${archived ? `  (previous file archived to ${archived})` : ''}`);
    console.log(`  ${kind}: ${rows.length} items  AUTO ${count('AUTO')}  REVIEW ${count('REVIEW')}  MISS ${count('MISS')}  DONE ${count('DONE')}`);
    if (extra) process.stdout.write(extra);
    console.log(`  Nothing was written to the database.`);
  } finally {
    await conn.end();
  }
}

main().catch(e => { console.error('[FATAL]', e.message); process.exit(1); });
