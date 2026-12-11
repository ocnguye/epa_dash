'use strict';
/**
 * scripts/lib/name_matching.js
 *
 * Name-matching rules shared by propose_resolutions.js and
 * apply_resolutions.js. Pure functions: no database access.
 *
 * Match classes, strongest first:
 *   exact        - same first (or preferred) + last name once case, accents,
 *                  punctuation, "Dr.", credentials and middle names/initials
 *                  are ignored; either name order
 *   nickname     - same last name, first names are nicknames of each other
 *                  from the built-in list (Jeff/Jeffrey, Mike/Michael, ...)
 *   fuzzy        - spelling variant (score = similarity): one typo in the
 *                  surname with the same first name (0.9), two typos (0.8),
 *                  full-name similarity >= 0.8, first-name similarity >= 0.8,
 *                  or a first name that is only a prefix (Dan/Danielle, 0.85)
 *   partial_last - first name fits, but the name's surname is only one part of
 *                  a multi-part/hyphenated surname
 *   initial      - same last name, first name given only as a matching initial
 *   surname      - the name is a single word equal to the user's surname
 *
 * "Strong" (may be applied automatically, if nothing else matches):
 *   exact, nickname, fuzzy >= 0.9.
 * "Plausible" (counts as a possible person, so blocks automatic resolution):
 *   every class above.
 *
 * Same person, two roles: one person can have a trainee profile and an
 * attending profile (e.g. a former trainee who is now an attending). Two
 * profiles count as the same person only if they share an email or username;
 * a matching name alone is never proof (two different people can share one).
 */

const stringSimilarity = require('string-similarity');

const NICKNAME_GROUPS = [
  ['jeff', 'jeffrey', 'geoffrey'], ['mike', 'michael', 'mick'], ['matt', 'matthew'],
  ['chris', 'christopher', 'christine', 'christina', 'kristopher'], ['alex', 'alexander', 'alexandra', 'alexis'],
  ['sam', 'samuel', 'samantha'], ['nick', 'nicholas', 'nicolas', 'nicole'], ['ben', 'benjamin'],
  ['dan', 'daniel', 'danny', 'danielle'], ['dave', 'david'], ['jon', 'john', 'jonathan', 'johnny', 'jack'],
  ['jim', 'james', 'jimmy', 'jamie'], ['bill', 'william', 'will', 'billy', 'liam'], ['bob', 'robert', 'rob', 'bobby', 'robbie'],
  ['tom', 'thomas', 'tommy'], ['tony', 'anthony'], ['joe', 'joseph', 'joey'], ['kate', 'katherine', 'kathryn', 'katie', 'kathy', 'catherine', 'cathy'],
  ['liz', 'elizabeth', 'beth', 'lizzie', 'eliza'], ['andy', 'andrew', 'drew'], ['steve', 'steven', 'stephen'],
  ['greg', 'gregory'], ['pat', 'patrick', 'patricia', 'patty'], ['kim', 'kimberly'], ['jen', 'jennifer', 'jenny'],
  ['abby', 'abigail'], ['zach', 'zachary', 'zack'], ['josh', 'joshua'], ['ed', 'edward', 'eddie', 'ted'],
  ['rick', 'richard', 'rich', 'dick'], ['tim', 'timothy'], ['ken', 'kenneth', 'kenny'], ['ron', 'ronald'],
  ['don', 'donald'], ['larry', 'lawrence'], ['charlie', 'charles', 'chuck'], ['max', 'maxwell', 'maximilian'],
  ['nate', 'nathan', 'nathaniel'], ['ally', 'allison', 'alison'], ['becky', 'rebecca'], ['deb', 'deborah', 'debbie'],
  ['sue', 'susan', 'suzanne'], ['meg', 'megan', 'margaret', 'maggie', 'peggy'], ['vicky', 'victoria', 'tori'],
  ['fred', 'frederick'], ['hank', 'henry'], ['jess', 'jessica', 'jessie'], ['manny', 'manuel'], ['ray', 'raymond'],
  ['sandy', 'sandra'], ['val', 'valerie'], ['wes', 'wesley'], ['phil', 'philip', 'phillip'], ['vince', 'vincent'],
];
const NICK = new Map();
for (const g of NICKNAME_GROUPS) for (const n of g) {
  if (!NICK.has(n)) NICK.set(n, new Set());
  for (const m of g) NICK.get(n).add(m);
}

const DROP_TOKENS = new Set(['dr', 'md', 'do', 'phd', 'mbbs', 'ms', 'mph', 'mba', 'rn', 'np', 'pa', 'facr', 'jr', 'sr', 'ii', 'iii', 'iv']);
const NON_PERSON = new Set(['none', 'n/a', 'na', 'unknown', 'tbd', 'nobody', 'n a']);

const RANK = { exact: 6, nickname: 5, fuzzy: 4, partial_last: 3, initial: 2, surname: 1 };

const fold = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const toks = s => fold(s).replace(/['’]/g, '').replace(/[^a-z]+/g, ' ').trim().split(' ').filter(t => t && !DROP_TOKENS.has(t));

/** Leading "Medical Student:"-style label on a raw name, or null. */
function labelOf(raw) {
  const m = String(raw ?? '').match(/^\s*([A-Za-z][A-Za-z ]*?)\s*:\s*\S/);
  return m ? m[1].trim() : null;
}

/** True for "None", "N/A", blank and similar non-names. */
function isNonPerson(raw) {
  const s = fold(raw).replace(/[^a-z/ ]/g, '').trim();
  return !s || NON_PERSON.has(s);
}

/** Tokens of a raw name in first ... last order ("Last, First" is reordered). */
function nameTokens(raw) {
  let s = String(raw ?? '').replace(/^\s*[A-Za-z][A-Za-z ]*:\s*/, '').replace(/\(.*?\)/g, ' ');
  if (s.includes(',')) {
    const [lastPart, ...rest] = s.split(',');
    const firstPart = toks(rest.join(' '));
    const lastToks = toks(lastPart);
    return firstPart.length ? [...firstPart, ...lastToks] : lastToks;
  }
  return toks(s);
}

const nickEq = (a, b) => a === b || (NICK.get(a)?.has(b) ?? false);
const prefixEq = (a, b) => (a.length >= 3 && b.startsWith(a)) || (b.length >= 3 && a.startsWith(b));

/** Damerau-Levenshtein (optimal string alignment) distance: typos incl. swapped letters. */
function typoDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    const cost = a[i - 1] === b[j - 1] ? 0 : 1;
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}
const sim = (a, b) => (a && b ? stringSimilarity.compareTwoStrings(a, b) : 0);

/**
 * Best match class of a tokenized name against one user, or null.
 * user: { first_name, last_name, preferred_name }
 */
function classify(tokens, user) {
  const ul = toks(user.last_name);
  const firsts = [toks(user.first_name)[0], toks(user.preferred_name)[0]].filter(Boolean);
  if (!ul.length || !tokens.length) return null;

  if (tokens.length === 1) {
    const t = tokens[0];
    return t === ul[ul.length - 1] || ul.includes(t) ? { cls: 'surname', score: 1 } : null;
  }

  let best = null;
  const consider = (cls, score) => {
    if (!best || RANK[cls] > RANK[best.cls] || (RANK[cls] === RANK[best.cls] && score > best.score)) best = { cls, score };
  };

  // As written (first ... last) and transposed (last ... first).
  const orders = [tokens];
  if (tokens.length > ul.length) orders.push([...tokens.slice(ul.length), ...tokens.slice(0, ul.length)]);

  for (const order of orders) {
    const tail = order.slice(-ul.length);
    const lastExact = tail.length === ul.length && tail.every((t, i) => t === ul[i]);
    const lastPartial = !lastExact && ul.length > 1 && ul.includes(order[order.length - 1]);
    const lastLen = lastExact ? ul.length : 1;
    const first = order.length > lastLen ? order[0] : '';

    if ((lastExact || lastPartial) && first) {
      if (firsts.includes(first)) consider(lastExact ? 'exact' : 'partial_last', 1);
      else if (firsts.some(f => nickEq(first, f))) consider(lastExact ? 'nickname' : 'partial_last', 1);
      else if (firsts.some(f => prefixEq(first, f))) consider(lastExact ? 'fuzzy' : 'partial_last', 0.85);
      else if (first.length === 1 && firsts.some(f => f[0] === first)) consider('initial', 1);
      else if (lastExact) {
        const fs = Math.max(0, ...firsts.map(f => sim(first, f)));
        if (fs >= 0.8) consider('fuzzy', fs);
      }
    }

    // Misspelled surname with a matching first name: 1 typo = 0.9 (strong), 2 = 0.8.
    if (!lastExact && order.length >= 2) {
      const first0 = order[0], last0 = order.slice(1).join('');
      const ulj = ul.join('');
      if (last0.length >= 4 && firsts.some(f => f === first0 || nickEq(first0, f))) {
        const dist = typoDistance(last0, ulj);
        if (dist === 1) consider('fuzzy', 0.9);
        else if (dist === 2 && ulj.length >= 7) consider('fuzzy', 0.8);
      }
    }

    // Whole-name spelling variant.
    const full = order.join(' ');
    const userFulls = firsts.map(f => `${f} ${ul.join(' ')}`);
    const fsim = Math.max(0, ...userFulls.map(u => sim(full, u)));
    if (fsim >= 0.8) consider('fuzzy', fsim);
  }
  return best;
}

const isStrong = m => !!m && (m.cls === 'exact' || m.cls === 'nickname' || (m.cls === 'fuzzy' && m.score >= 0.9));
const isPlausible = m => !!m;

/**
 * Every attending/trainee user the name could plausibly be, strongest first.
 * users: rows with user_id, first_name, last_name, preferred_name, role, pgy, pgy_note (+ username, email for samePerson)
 */
function plausibleUsers(raw, users) {
  const tokens = nameTokens(raw);
  const out = [];
  for (const u of users) {
    if (u.role !== 'attending' && u.role !== 'trainee') continue;
    const m = classify(tokens, u);
    if (isPlausible(m)) out.push({ user: u, ...m });
  }
  out.sort((a, b) => RANK[b.cls] - RANK[a.cls] || b.score - a.score);
  return { tokens, matches: out };
}

/** "#80 Jane Doe (trainee, PGY 3)" */
function describeUser(u) {
  const name = `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim();
  const pref = u.preferred_name ? ` "${u.preferred_name}"` : '';
  const pgy = u.role === 'trainee' ? (u.pgy_note ? `, ${u.pgy_note}` : u.pgy != null ? `, PGY ${u.pgy}` : '') : '';
  return `#${u.user_id} ${name}${pref} (${u.role}${pgy})`;
}

const norm = v => String(v ?? '').trim().toLowerCase();

/** True if two profiles in different roles belong to one person (shared email or username). */
function samePerson(a, b) {
  if (!a || !b || a.user_id === b.user_id || a.role === b.role) return false;
  const ea = norm(a.email), eb = norm(b.email), ua = norm(a.username), ub = norm(b.username);
  return (!!ea && ea === eb) || (!!ua && ua === ub);
}

const describeMatch = m => `${describeUser(m.user)} [${m.cls}${m.cls === 'fuzzy' ? ' ' + m.score.toFixed(2) : ''}]`;

module.exports = {
  nameTokens, classify, plausibleUsers, isStrong, labelOf, isNonPerson,
  describeUser, describeMatch, samePerson, sim, fold, RANK,
};
