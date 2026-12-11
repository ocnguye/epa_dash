#!/usr/bin/env node
/**
 * scripts/extract_epa.js
 *
 * Reads report_participants (trainees only) and the corresponding
 * ContentText from reports, extracts EPA scores, and writes to epa_scores.
 *
 * Prerequisites: extract_personnel.js and manual_resolve.js must have run
 * first so that report_participants is populated.
 *
 * Unresolved cases are written to output/unmatched_epas.csv (column
 * "reason") and never to epa_scores; propose_resolutions.js epas turns them
 * into a review sheet:
 *   no_participant_match - score found, but no trainee on the report matches
 *   no_score             - EPA label present but NR/blank (nothing to record)
 *   multiple_scores      - one trainee got more than one distinct score from
 *                          the text (e.g. "EPA: 3, 4", or two EPA tokens)
 *   conflicts_existing   - the trainee already has a different score on this
 *                          report in epa_scores
 *   unlabeled_score      - a score after a trainee's name with no "EPA" label
 *                          ("Resident(s) PGY6/7: Samantha Lee 4"); see
 *                          scripts/lib/unlabeled_score.js. Always reviewed,
 *                          and dropped if the trainee also has a labeled score
 * A trainee has at most one score per report, so only an unambiguous single
 * score for a trainee with no score yet is inserted. A score that is already
 * recorded is skipped. Existing rows are never updated or deleted.
 *
 * Usage:
 *   node scripts/extract_epa.js --dry-run [--limit N] [--report-id ID]
 *   node scripts/extract_epa.js --write   [--limit N] [--force]
 *
 * Options:
 *   --dry-run      Show what would be written without touching the DB.
 *   --write        Commit to DB.
 *   --limit N      Reports to process (default 100; 0 = all).
 *   --report-id ID Single report by ReportID.
 *   --force        No longer has any effect: a different existing score is
 *                  always reported as conflicts_existing, never overwritten.
 */

'use strict';

require('dotenv').config();

const fs    = require('fs');
const path  = require('path');
const mysql = require('mysql2/promise');
const { splitUnlabeledScore } = require('./lib/unlabeled_score');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');

// ─── Output directory ─────────────────────────────────────────────────────────

const OUTPUT_DIR = path.resolve(__dirname, '../output');
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

function writeCSV(filePath, rows, headers) {
  const escape = v => {
    if (v == null) return '';
    const s = String(v);
    return /[,"\n]/.test(s) ? `"${s.replace(/"/g,'""')}"` : s;
  };
  const lines = [headers.join(','), ...rows.map(r => headers.map(h => escape(r[h])).join(','))];
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
}

// ─── DB config ────────────────────────────────────────────────────────────────

function getRdsConfig() {
  const host=process.env.AWS_RDS_HOST, user=process.env.AWS_RDS_USER,
        password=process.env.AWS_RDS_PWD, database=process.env.AWS_RDS_DB,
        port=Number(process.env.AWS_RDS_PORT||3306);
  if (!host||!user||!password||!database)
    throw new Error('Missing env vars: AWS_RDS_HOST, AWS_RDS_USER, AWS_RDS_PWD, AWS_RDS_DB');
  return {host,user,password,database,port,multipleStatements:false};
}

// ─── Name parsing (duplicated from extract_personnel.js — KEEP THESE IN SYNC) ─
//
// NOTE: this block must mirror extract_personnel.js's parsing logic exactly.
// It has drifted out of sync multiple times already (missing the label-split
// fix and the title-lookbehind fix). If you patch parsing in
// extract_personnel.js again, apply the same change here — these are two
// independent copies, not a shared module, so nothing propagates
// automatically. Strongly consider extracting both into a shared
// lib/personnelParsing.js to stop this recurring.

function stripPunct(s) { return s ? s.replace(/^\p{P}+|\p{P}+$/gu, '').trim() : ''; }

const REJECT_RE = /^(?:none\.?|n\/a|na|resident|resident\(s\)|trainee|attending|fellow|faculty|note|nr|not\s+present|available|dr\.?|doctor|prof\.?)$/i;
const SUFFIX_RE = /(?:,\s*|\s+)(?:MD|DO|PhD|RN|PA-C|PA|NP|MBBS|FRCR|FRCPC|MSK\s+Radiology\s+Fellow|Radiology\s+Fellow|Fellow|PGY\s*[\d\/\-]+)\.?(?:\s*,.*)?$/i;
const PREFIX_RE = /^(?:Dr\.?|Doctor|Prof\.?|Professor|Mr\.?|Mrs\.?|Ms\.?)\s+/i;
const PAREN_RE  = /\([^)]*\)/g;
const DISCLAIMER_RE     = /[,.]?\s*(?:not\s+present|but\s+readily|available\s+for|for\s+the\s+procedure|readily\s+available).*/gi;
const TRAINING_LEVEL_RE = /\b(?:R|PGY)\s*[-/]?\s*\d+\b/gi;

function cleanName(raw) {
  if (!raw) return null;
  let n = raw.trim()
    .replace(/\s+/g, ' ').replace(PAREN_RE, '').replace(DISCLAIMER_RE, '')
    .replace(SUFFIX_RE, '').replace(PREFIX_RE, '').replace(TRAINING_LEVEL_RE, '')
    .replace(/[\.\s]+$/g, '').trim();
  n = stripPunct(n);
  if (!n || n.length < 2 || /^\d+$/.test(n)) return null;
  if (REJECT_RE.test(n)) return null;
  if (/\b(?:not|but|for|the|available|present|procedure)\b/i.test(n)) return null;
  return n;
}

function stripCredentials(raw) {
  return raw
    .replace(/\bM\.D\.?\b/gi,'MD').replace(/\bD\.O\.?\b/gi,'DO')
    .replace(/\bP\.H\.D\.?\b/gi,'PhD').replace(/\bR\.N\.?\b/gi,'RN')
    .replace(/\bP\.A\-C\.?\b/gi,'PA-C').replace(/\bP\.A\.?\b/gi,'PA')
    .replace(/\bN\.P\.?\b/gi,'NP').replace(/\bM\.B\.B\.S\.?\b/gi,'MBBS')
    .replace(/\bF\.R\.C\.R\.?\b/gi,'FRCR').replace(/\bF\.R\.C\.P\.C\.?\b/gi,'FRCPC')
    .replace(/\b(MD|DO|PhD|RN|PA-C|PA|NP|MBBS|FRCR|FRCPC)\b/gi,'')
    .replace(/\s*[.,]+\s*$/g,'').replace(/\s+/g,' ').trim();
}

function splitNamesLoose(val, knownLastNames) {
  if (!val) return [];
  let s = stripCredentials(val)
    .replace(/\s*;\s*/g,'|').replace(/\s*\/\s*/g,'|').replace(/\s*&\s*/g,'|')
    .replace(/\s+and\s+/gi,'|')
    // FIX: don't split on the period after a title abbreviation (Dr., Mr., etc.)
    // — was previously splitting "Dr. Aslanyan" into "Dr" + "Aslanyan"
    .replace(/(?<!\b(?:Dr|Mr|Mrs|Ms|Prof|Doctor|Professor))(?<=\b\w{2,})\.\s+(?=[A-Z][a-z])/g,'|')
    .replace(/,\s+(?=[A-Z][a-z]+)/g, (match, offset, str) => {
      const before = str.slice(0, offset).split('|').pop().trim();
      const after  = str.slice(offset + match.length).split(/[|,]/)[0].trim();
      if (before.split(/\s+/).length === 1 && after.split(/\s+/).length === 1) {
        if (knownLastNames && knownLastNames.has(after.toLowerCase())) return '|';
        return ' ';
      }
      return '|';
    });
  return s.split('|').map(p => p.replace(/[.,]+$/,'').trim()).filter(Boolean);
}

function splitByKnownNames(val, knownLastNames) {
  const words = val.split(/\s+/);
  for (let i = 1; i < words.length-1; i++) {
    const w = words[i].toLowerCase().replace(/[^a-z]/g,'');
    if (knownLastNames.has(w) && /^[A-Z]/.test(words[i+1]))
      return [words.slice(0,i+1).join(' '), words.slice(i+1).join(' ')];
  }
  return [val];
}

// ─── Personnel field parsing ──────────────────────────────────────────────────
//
// FIX: reports can be delimited two different ways:
//   1. (old format) double-space or newline separated fields, e.g.
//      "Resident(s) PGY6/7: X  Trainee EPA: 3"
//   2. (new format) single-space separated, run-on text, e.g.
//      "...Resident(s) PGY6/7: Dudley Charles Trainee EPA: 3 Resident(s) PGY1-5: None..."
//
// The old splitter only broke on \n or 2+ spaces/tabs. In format 2 that
// collapses the whole Procedural Personnel block into ONE field, so the
// ^Resident anchored LABEL_RE below never matches beyond the very first
// occurrence at position 0 of the string — which is why "EPA:" /
// "Trainee EPA:" immediately following a trainee name stopped being
// captured once reports switched to the run-on format. Splitting right
// before each recognized label (in addition to the old delimiters) restores
// each label — including "Trainee EPA:" — as its own field again.

// FIX: the EPA alternative below used to be `(?:Trainee\s+)?EPA` — with the
// "Trainee " prefix optional, a global .split() on this zero-width lookahead
// found TWO independent match positions inside "Trainee EPA:": one right
// before "Trainee" (prefix matched) and another right before "EPA" (prefix
// skipped, since it's optional). That split "...Trainee EPA: 3" into the
// separate fields "Trainee" and "EPA: 3" instead of one "Trainee EPA: 3"
// field — which broke the fields[fi+1] adjacency check below for every
// occurrence of "Trainee EPA:" (the label this pipeline is documented to use
// most commonly), independent of whatever else surrounds it. Splitting the
// alternative into "Trainee\s+EPA" (the common case, matched as one unit)
// and "(?<!Trainee\s)EPA" (bare EPA, but never when it's really the tail end
// of "Trainee EPA") keeps each phrasing intact as a single field again.
const LABEL_SPLIT_RE = /(?=\b(?:Attending(?:\(s\))?(?:\s+physician(?:s)?)?|Resident(?:\(s\))?(?:\s*PGY\s*[\d\/\-]+)?|Advanced\s+practice\s+provider(?:\(s\))?|Trainee\s+EPA|(?<!Trainee\s)EPA)\s*[:#])/gi;

function getPersonnelFields(text) {
  if (!text) return [];
  const idx = text.search(/Procedural\s+Personnel/i);
  if (idx === -1) return [];
  const raw = text.slice(idx).split(/\n\s*\n/)[0]
    .replace(/^.*?Procedural\s+Personnel\s*/i, ''); // strip the section header itself
  return raw
    .split(LABEL_SPLIT_RE)
    .flatMap(chunk => chunk.split(/[ \t]{2,}|\r?\n/))
    .map(s => s.trim())
    .filter(Boolean);
}

// ─── Participant matching ─────────────────────────────────────────────────────

// Normalise a name for fuzzy comparison
function normName(s) {
  return (s||'').toLowerCase()
    .replace(/\b(dr\.?|doctor|prof\.?|mr\.?|mrs\.?|ms\.?)\s+/gi,'')
    .replace(/\b(md|do|phd|rn|pa-c|pa|np|mbbs|frcr|frcpc|fellow|pgy\s*[\d\/\-]+)\b\.?/gi,'')
    .replace(/\([^)]*\)/g,'')
    .replace(/[^a-z\s]/g,' ')
    .replace(/\s+/g,' ').trim();
}

function nameSimilarity(a, b) {
  if (!a||!b) return 0;
  const aTokens=new Set(a.split(' ')), bTokens=new Set(b.split(' '));
  const aLast=a.split(' ').pop(), bLast=b.split(' ').pop();
  let score = aLast===bLast ? 0.6 : 0;
  let overlap=0; for (const t of aTokens) if(bTokens.has(t)) overlap++;
  score += (overlap/Math.max(aTokens.size,bTokens.size))*0.3;
  if (a[0]&&b[0]&&a[0]===b[0]) score+=0.1;
  return score;
}

// Match a raw name string to one of the known participants for this report.
// Uses the same splitting logic as extract_personnel.js so that e.g.
// "Rodriguez, Chen" is correctly treated as two last-names rather than
// Last, First before attempting any fuzzy match.
function matchParticipant(rawName, normParticipants, knownLastNames) {
  // Split the raw fragment into individual candidate names first
  const candidates = [];
  for (const chunk of splitNamesLoose(rawName, knownLastNames)) {
    for (const name of splitByKnownNames(chunk, knownLastNames)) {
      const c = cleanName(name);
      if (c) candidates.push(c);
    }
  }

  for (const candidate of candidates) {
    const n = normName(candidate);
    if (!n) continue;

    // 1. Exact source_text match
    const exact = normParticipants.find(p => normName(p.source_text) === n);
    if (exact) return exact;

    // 2. Participant source_text is contained within candidate
    //    (e.g. source_text="Chen", candidate="Chen Michael")
    const partial = normParticipants.find(p => {
      const st = normName(p.source_text);
      return st && n.includes(st) && st.length > 2;
    });
    if (partial) return partial;

    // 3. Similarity fallback
    let best=null, bestScore=0;
    for (const p of normParticipants) {
      const s = nameSimilarity(n, p.norm);
      if (s > bestScore) { bestScore=s; best=p; }
    }
    if (normParticipants.length === 1) return normParticipants[0];
    if (bestScore >= 0.5) return best;
  }

  return null;
}

// ─── EPA extraction from ContentText ─────────────────────────────────────────

// FIX: an EPA / Trainee EPA label doesn't always sit in the field that
// immediately follows its trainee's "Resident(s):" field — another label
// (most commonly "Attending(s):") can be interleaved between the trainee's
// name and their score, e.g.:
//   Resident(s) PGY6/7: Dudley Charles  Attending(s): Dr. Smith  Trainee EPA: 3
// After getPersonnelFields() splits this into separate fields, the middle
// "Attending(s): ..." field breaks the old fields[fi+1]-only lookahead, and
// the trailing "Trainee EPA: 3" field starts with neither "Resident" nor
// "and", so it fell into the `lastWasResident = false; continue;` branch and
// was dropped without ever reaching processField(). This is the main reason
// the number of extracted scores has dropped — the label just needs to sit
// somewhere *after* a trainee in the report, not necessarily immediately
// after their name. This check runs processField() on any field carrying an
// EPA label, whether or not it was itself the resident line; processField()
// already falls back to lastMatchedParticipant when there's no name text
// right before the anchor, so the score correctly attaches to whichever
// trainee was most recently identified on this report.
const STANDALONE_EPA_RE = /^(?:Trainee\s+)?EPA\s*[:#]/i;

function extractEpaAssignments(text, participants, reportId, knownLastNames) {
  const fields = getPersonnelFields(text);
  // FIX: LABEL_SPLIT_RE (above) treats ":" and "#" as interchangeable label
  // delimiters for every label, Resident included — so a report using
  // "Resident(s) PGY6/7#" gets split into its own field correctly, but this
  // regex previously only recognized ":" and silently failed to match that
  // field. That meant the trainee named in it was never registered, so
  // lastMatchedParticipant never got set, and every EPA score depending on
  // it (including ones reached via the STANDALONE_EPA_RE fallback) had no
  // participant to attach to and landed in unmatched_epas.csv as
  // no_participant_match. Accepting "#" here too keeps this in sync with
  // what the splitter itself already recognizes.
  const LABEL_RE = /^Resident(?:\(s\))?\s*(?:PGY\s*[\d\/\-]+\s*)?[:#]\s*(.*)/i;
  const EPA_RE   = /\b(?:Trainee\s+)?EPA\s*[:#]?\s*([1-5NR]?(?:\s*[,;\/&]\s*[1-5])*)/gi;

  const scores    = [];
  const unmatched = [];
  let lastWasResident = false;
  let lastMatchedParticipant = null;

  // A trainee has at most one EPA score per report. Collect every score each
  // participant gets from the text, then (at the end) keep it only if there is
  // exactly one distinct score; otherwise report it as multiple_scores for
  // manual review instead of guessing (this used to keep the first one).
  const byParticipant = new Map(); // participant id -> { names: Set, epas: Set }
  const unlabeled = [];            // { participant|null, name, score } for review only

  const normParticipants = participants.map(p => ({
    ...p,
    norm: normName(`${p.user_first||''} ${p.user_last||''} ${p.source_text||''}`)
  }));

  const processField = (content) => {
    let c = content
      .replace(/\band\s+/gi, '|')
      .replace(/\bTrainee\s*:\s*([1-5]|NR)\b/gi, 'EPA: $1');

    const anchors = [];
    let m;
    const re = new RegExp(EPA_RE.source, 'gi');
    while ((m = re.exec(c)) !== null) {
      const scoreStr = (m[1]||'').trim().toUpperCase();
      const epas = [];
      if (scoreStr && scoreStr !== 'NR')
        for (const dm of scoreStr.matchAll(/\b([1-5])\b/g)) epas.push(parseInt(dm[1],10));
      anchors.push({ index: m.index, end: m.index+m[0].length, epas, raw: m[0], nr: scoreStr==='NR' });
    }

    // FIX: a field can name a trainee with no EPA info at all (e.g. a
    // "Resident(s):" field whose score genuinely lives in a separate field
    // further down). Previously lastMatchedParticipant was only ever set
    // from inside the anchor loop below, so a name-only field never updated
    // it — leaving a later standalone EPA field (see STANDALONE_EPA_RE) with
    // no participant to attach to even though a trainee had clearly just
    // been named. Match the whole field as a name in that case so scope is
    // tracked correctly either way.
    if (anchors.length === 0) {
      // Unlabeled score fallback: only reached when the field has no EPA
      // label at all (the label-based parsing above found no anchors).
      const u = splitUnlabeledScore(content);
      const namePart = (u ? u.name : c.replace(/\|/g, ' ')).trim();
      if (namePart) {
        const participant = matchParticipant(namePart, normParticipants, knownLastNames);
        if (participant) lastMatchedParticipant = participant;
        if (u) unlabeled.push({ participant, name: u.name, score: u.score });
      }
      return;
    }

    for (let i=0; i<anchors.length; i++) {
      const anchor=anchors[i], prevEnd=i===0?0:anchors[i-1].end;
      const namePart = c.slice(prevEnd, anchor.index)
        .trim()
        .replace(/\s*Trainee\s*$/i,'')
        .replace(/\|/g,' ')
        .trim();

      let participant = null;
      if (namePart) {
        participant = matchParticipant(namePart, normParticipants, knownLastNames);
        if (participant) lastMatchedParticipant = participant;
      } else {
        participant = lastMatchedParticipant;
      }

      if (anchor.nr || anchor.epas.length===0) {
        if (participant) unmatched.push({ reason:'no_score', participantId:participant.id, rawName:namePart||'(continued)', reportId });
        continue;
      }

      if (!participant) {
        unmatched.push({ reason:'no_participant_match', rawName:namePart, reportId, epas:anchor.epas.join('|') });
        continue;
      }

      if (!byParticipant.has(participant.id)) byParticipant.set(participant.id, { names: new Set(), epas: new Set() });
      const acc = byParticipant.get(participant.id);
      acc.names.add(namePart || '(continued)');
      for (const score of anchor.epas) acc.epas.add(Number(score));
    }
  };

  for (let fi = 0; fi < fields.length; fi++) {
    const field = fields[fi];

    const andCont = field.match(/^and\s+(.+)/i);
    if (andCont && lastWasResident) { processField(andCont[1].trim()); continue; }

    const lm = field.match(LABEL_RE);
    if (lm) {
      lastWasResident = true;

      let content = lm[1].trim();
      if (content && !content.match(/EPA/i)) {
        const next = fields[fi + 1] || '';
        const nextEpa = next.match(/^(?:Trainee\s+)?EPA\s*[:#]?\s*([1-5NR].*)/i);
        if (nextEpa) {
          content = content + '  Trainee EPA: ' + nextEpa[1].trim();
          fi++;
        }
      }

      if (content) processField(content);
      continue;
    }

    // FIX (see note above STANDALONE_EPA_RE): don't drop EPA-labeled fields
    // just because they didn't start with "Resident". Run them through
    // processField() so the score attaches to lastMatchedParticipant.
    if (STANDALONE_EPA_RE.test(field)) {
      processField(field);
      continue;
    }

    lastWasResident = false;
  }

  // Unlabeled scores are never written automatically. A labeled score for the
  // same trainee wins (the digit was then probably something else).
  for (const u of unlabeled) {
    if (u.participant && byParticipant.has(u.participant.id)) continue;
    if (u.score === 'NR') {
      if (u.participant) unmatched.push({ reason:'no_score', participantId:u.participant.id, rawName:u.name, reportId });
      continue;
    }
    unmatched.push({ reason:'unlabeled_score', participantId:u.participant ? u.participant.id : '', rawName:u.name, reportId, epas:String(u.score) });
  }

  for (const [participantId, acc] of byParticipant) {
    const distinct = [...acc.epas].sort((a, b) => a - b);
    if (distinct.length === 1) {
      scores.push({ participantId, score: distinct[0] });
    } else {
      unmatched.push({
        reason: 'multiple_scores', participantId, reportId,
        rawName: [...acc.names].join(' / '), epas: distinct.join('|'),
      });
    }
  }

  return { scores, unmatched };
}

// ─── Fetch ────────────────────────────────────────────────────────────────────

async function fetchReportsWithParticipants(conn, limit, reportId) {
  let where = `rp.role = 'trainee'`;
  const params = [];
  if (reportId) { where += ' AND rp.report_id = ?'; params.push(reportId); }

  let sql = `
    SELECT
      rp.id            AS participantId,
      rp.report_id     AS reportId,
      rp.source_text,
      rp.user_id,
      u.first_name     AS user_first,
      u.last_name      AS user_last,
      r.ContentText
    FROM report_participants rp
    JOIN reports r ON r.ReportID = rp.report_id
    LEFT JOIN users u ON u.user_id = rp.user_id
    WHERE ${where}
    ORDER BY rp.report_id
  `;

  if (!reportId && limit > 0) {
    sql = `
      SELECT
        rp.id            AS participantId,
        rp.report_id     AS reportId,
        rp.source_text,
        rp.user_id,
        u.first_name     AS user_first,
        u.last_name      AS user_last,
        r.ContentText
      FROM report_participants rp
      JOIN reports r ON r.ReportID = rp.report_id
      LEFT JOIN users u ON u.user_id = rp.user_id
      WHERE rp.role = 'trainee'
        AND rp.report_id IN (
          SELECT DISTINCT report_id FROM report_participants
          WHERE role = 'trainee' LIMIT ${Number(limit)}
        )
      ORDER BY rp.report_id
    `;
  }

  const [rows] = await conn.execute(sql, params);

  const byReport = new Map();
  for (const row of rows) {
    if (!byReport.has(row.reportId)) {
      byReport.set(row.reportId, { ContentText: row.ContentText, participants: [] });
    }
    byReport.get(row.reportId).participants.push({
      id:          row.participantId,
      source_text: row.source_text,
      user_id:     row.user_id,
      user_first:  row.user_first,
      user_last:   row.user_last,
    });
  }
  return byReport;
}

async function buildLastNames(conn) {
  const [users] = await conn.execute(
    'SELECT last_name FROM users WHERE last_name IS NOT NULL'
  );
  return new Set(users.map(u => u.last_name.trim().toLowerCase()));
}

// ─── DB writes ────────────────────────────────────────────────────────────────

async function writeScore(conn, participantId, score) {
  // Callers only pass scores for participants with no score yet (see
  // splitByExisting). The unique key (report_participant_id, epa_score) makes
  // an exact repeat a no-op instead of a second row.
  const [res] = await conn.execute(
    `INSERT IGNORE INTO epa_scores (report_participant_id, epa_score) VALUES (?, ?)`,
    [Number(participantId), Number(score)],
  );
  return res.affectedRows ? 'written' : 'skipped';
}

// Read-only: existing scores for these participants, as id -> Set(score).
async function loadExistingScores(conn, participantIds) {
  const out = new Map();
  const ids = [...new Set(participantIds.map(Number))];
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000);
    const [rows] = await conn.query(
      `SELECT report_participant_id, epa_score FROM epa_scores WHERE report_participant_id IN (?)`, [chunk]);
    for (const r of rows) {
      const k = Number(r.report_participant_id);
      if (!out.has(k)) out.set(k, new Set());
      out.get(k).add(Number(r.epa_score));
    }
  }
  return out;
}

// Split extracted scores into: to insert, already recorded, and conflicts
// (trainee already has a different score on the report -> manual review).
function splitByExisting(allScores, existing) {
  const toWrite = [], already = [], conflicts = [];
  for (const s of allScores) {
    const have = existing.get(Number(s.participantId));
    if (!have || !have.size) toWrite.push(s);
    else if (have.has(Number(s.score)) && have.size === 1) already.push(s);
    else conflicts.push({
      reason: 'conflicts_existing', participantId: s.participantId, reportId: s.reportId,
      rawName: '', epas: String(s.score), existing: [...have].sort().join('|'),
    });
  }
  return { toWrite, already, conflicts };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const argv = yargs(hideBin(process.argv))
    .option('dry-run',   {type:'boolean',default:false})
    .option('write',     {type:'boolean',default:false})
    .option('limit',     {type:'number', default:100})
    .option('report-id', {type:'string', default:null})
    .option('force',     {type:'boolean',default:false})
    .check(argv=>{
      if (!argv['dry-run']&&!argv.write) throw new Error('Pass --dry-run or --write.');
      if (argv['dry-run']&&argv.write)   throw new Error('--dry-run and --write are mutually exclusive.');
      return true;
    }).argv;

  let conn;
  try { conn = await mysql.createConnection(getRdsConfig()); }
  catch(e) { console.error('[FATAL]',e.message); process.exit(1); }

  console.log('[INFO] Fetching trainee participants and report text…');
  const [byReport, knownLastNames] = await Promise.all([
    fetchReportsWithParticipants(conn, argv['report-id']?0:argv.limit, argv['report-id']),
    buildLastNames(conn),
  ]);
  console.log(`[INFO] Processing ${byReport.size} report(s) with ${knownLastNames.size} known last names…`);

  const allScores=[], allUnmatched=[];

  for (const [reportId, {ContentText, participants}] of byReport) {
    const {scores, unmatched} = extractEpaAssignments(ContentText, participants, reportId, knownLastNames);
    for (const s of scores)    allScores.push({reportId, ...s});
    for (const u of unmatched) allUnmatched.push({...u});
  }

  if (argv.force) console.warn('[WARN] --force has no effect: different existing scores are reported, never overwritten.');
  // Read-only check against what is already recorded (dry run and write alike).
  const existing = await loadExistingScores(conn, allScores.map(s => s.participantId));
  const { toWrite, already, conflicts } = splitByExisting(allScores, existing);
  allUnmatched.push(...conflicts);

  function printSummary(allScores, allUnmatched, byReport, knownLastNames, writeStats) {
    const totalScores            = allScores.length;
    const unmatchedNoScore       = allUnmatched.filter(u=>u.reason==='no_score').length;
    const unmatchedNoParticipant = allUnmatched.filter(u=>u.reason==='no_participant_match').length;
    const unmatchedMultiple      = allUnmatched.filter(u=>u.reason==='multiple_scores').length;
    const unmatchedConflict      = allUnmatched.filter(u=>u.reason==='conflicts_existing').length;
    const totalAttempted         = totalScores + unmatchedNoParticipant + unmatchedMultiple;
    const pct = (n,d) => d ? `${((n/d)*100).toFixed(1)}%` : 'n/a';
    const W=72, LINE='═'.repeat(W), DASH='─'.repeat(W);
    const row=(l,v)=>console.log(`  ${l.padEnd(38)} : ${v}`);
    console.log('\n'+LINE); console.log('  EPA EXTRACTION SUMMARY'); console.log(LINE);
    row('Reports processed',         byReport.size);
    row('Known last names loaded',   knownLastNames.size);
    console.log(DASH);
    row('Total EPA slots found',     totalAttempted);
    row('  Assigned to participant', `${totalScores}  (${pct(totalScores, totalAttempted)})`);
    row('  No participant match',    `${unmatchedNoParticipant}  (${pct(unmatchedNoParticipant, totalAttempted)})`);
    console.log(DASH);
    row('  Multiple scores (review)', `${unmatchedMultiple}  (${pct(unmatchedMultiple, totalAttempted)})`);
    row('  Unlabeled score (review)', allUnmatched.filter(u=>u.reason==='unlabeled_score').length);
    console.log(DASH);
    row('Single scores assigned',    totalScores);
    row('  Already recorded',        already.length);
    row('  Differ from recorded (review)', unmatchedConflict);
    if (writeStats) {
      row('  Written to DB',         writeStats.written);
      if (writeStats.skipped) row('  Skipped at write time', writeStats.skipped);
    } else {
      row('  Would be written',      `${toWrite.length}  (dry-run)`);
    }
    row('  NR / missing score',      unmatchedNoScore);
    if (writeStats?.errors) { console.log(DASH); row('Errors', writeStats.errors); }
    console.log(LINE+'\n');
  }

  // ── Dry-run ────────────────────────────────────────────────────────────────
  if (argv['dry-run']) {
    console.log('\n'+'═'.repeat(72));
    console.log('  DRY-RUN — EPA score assignments'); console.log('═'.repeat(72));
    for (const s of toWrite)
      console.log(`  report=${s.reportId}  participant=${s.participantId}  score=${s.score}`);
    const forReview = allUnmatched.filter(u => ['multiple_scores','conflicts_existing','unlabeled_score'].includes(u.reason));
    if (forReview.length) {
      console.log('\n  For manual review (NOT written):');
      for (const u of forReview)
        console.log(`  report=${u.reportId}  participant=${u.participantId}  reason=${u.reason}  scores=${u.epas}` +
          (u.existing ? `  recorded=${u.existing}` : '') + (u.rawName ? `  name="${u.rawName}"` : ''));
    }
    const rest = allUnmatched.filter(u => !forReview.includes(u));
    if (rest.length) {
      console.log('\n  Unmatched:');
      for (const u of rest)
        console.log(`  report=${u.reportId}  reason=${u.reason}  name="${u.rawName||''}"  epas=${u.epas||''}`);
    }
    printSummary(allScores, allUnmatched, byReport, knownLastNames, null);
    console.log('  No data was written. Run with --write to commit.\n');
    await conn.end(); return;
  }

  // ── Write ──────────────────────────────────────────────────────────────────
  let written=0, skipped=0, errors=0;
  const PROGRESS=500;

  for (let i=0; i<toWrite.length; i++) {
    const {participantId, score, reportId} = toWrite[i];
    try {
      const status = await writeScore(conn, participantId, score);
      if (status==='written') written++; else skipped++;
    } catch(e) {
      errors++;
      console.error(`\n[ERROR] report=${reportId} participant=${participantId} score=${score}: ${e.message}`);
    }
    if ((i+1)%PROGRESS===0||i+1===toWrite.length)
      process.stdout.write(`  ${i+1}/${toWrite.length} — written: ${written}  skipped: ${skipped}  errors: ${errors}\r`);
  }

  await conn.end();
  console.log('');

  printSummary(allScores, allUnmatched, byReport, knownLastNames, {written, skipped, errors});

  // FIX: these were previously undeclared in this scope (only existed inside
  // printSummary's closure), which threw a ReferenceError on every --write
  // run right after the DB writes had already completed.
  const unmatchedNoParticipant = allUnmatched.filter(u=>u.reason==='no_participant_match').length;
  const unmatchedNoScore       = allUnmatched.filter(u=>u.reason==='no_score').length;

  const unmatchedFile = 'unmatched_epas.csv';
  writeCSV(path.join(OUTPUT_DIR, unmatchedFile),
    allUnmatched.map(u=>({reportId:u.reportId,participantId:u.participantId||'',reason:u.reason,rawName:u.rawName||'',epas:u.epas||'',existing:u.existing||''})),
    ['reportId','participantId','reason','rawName','epas','existing']
  );
  console.log(`[INFO] ${unmatchedFile}: ${allUnmatched.length} rows`);
  console.log(`[INFO]   no_participant_match : ${unmatchedNoParticipant}`);
  console.log(`[INFO]   no_score (NR/blank)  : ${unmatchedNoScore}`);
  console.log(`[INFO]   multiple_scores      : ${allUnmatched.filter(u=>u.reason==='multiple_scores').length}`);
  console.log(`[INFO]   conflicts_existing   : ${allUnmatched.filter(u=>u.reason==='conflicts_existing').length}`);
  console.log(`[INFO]   unlabeled_score      : ${allUnmatched.filter(u=>u.reason==='unlabeled_score').length}`);
  if (allUnmatched.length)
    console.log(`[INFO] Next: node scripts/propose_resolutions.js epas`);
}

if (require.main===module) main().catch(err=>{console.error('\n[FATAL]',err.message);process.exit(1);});