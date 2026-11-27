// Fast drop-in replacement for makefun-diff 1.0.0 (make.fun's own line diff).
//
// Returns exactly what makefun-diff 1.0.0 returns for the same input, but
// faster: lines are interned to integer ids once (so every comparison in the
// search is one integer compare), and Myers's greedy search runs over flat
// typed arrays instead of jsdiff's per-path linked lists of components, so
// nothing is allocated inside the search. The search itself is the same
// rule, step for step: common prefix, then common suffix, then Myers's
// greedy search from the first lines, keeping on each diagonal the path
// reaching furthest into the old text, taking the deletion when a deletion
// and an insertion reach the same point, never moving past either text's
// end, pruning no edge diagonal, and following every run of equal lines as
// far as it goes; the first path to reach both ends is the script. The
// script is recovered by walking the stored furthest-reaching points back,
// re-applying the same choice rule at every step, so it is the same script
// the reference's linked paths carry.
//
// Patch format (unchanged): "makefun-diff/1 old=N new=M hunks=H
// deleted=D inserted=I", then per hunk "@ os ol ns nl" and one line per
// line it covers ("=" kept, "-" deleted, "+" inserted); each run of
// changes lists its deletions before its insertions, shows up to 3 kept
// lines before and after it, and two runs at most 6 kept lines apart share
// a hunk. A line ending its text with no newline is written with one and
// followed by a line "%". Identical texts are the header line alone.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * A text's lines as integer ids. Lines are interned through one map shared
 * by both texts, so equal lines (same code units, newline or its absence
 * included) share one id. `strs` holds each unique line's text, in id
 * order, for writing the patch back out.
 */
function tokenize(text, map, strs) {
  const ids = [];
  const len = text.length;
  let pos = 0;
  while (pos < len) {
    const idx = text.indexOf('\n', pos);
    const end = idx === -1 ? len : idx + 1;
    const line = text.slice(pos, end);
    let id = map.get(line);
    if (id === undefined) {
      id = strs.length;
      map.set(line, id);
      strs.push(line);
    }
    ids.push(id);
    pos = end;
  }
  return Int32Array.from(ids);
}

/**
 * The edit script of the middle region (two integer-id line arrays) as
 * runs [{ kind, count }], in order, by the reference's exact rule.
 *
 * The furthest-reaching point of every (d, k) is kept in one flat
 * Int32Array V: level d starts at d*d and holds 2d+1 entries, entry
 * k + d being the old lines consumed on diagonal k (or -1 when no path
 * reached that diagonal). The backtrack re-applies the forward choice
 * rule at each step, so the script it recovers is the reference's.
 */
function editRuns(a, b, n, m) {
  // Room for d up to 4096 (the practice cases need ~4000), but never
  // more than the texts' own length can need (d <= n + m always); the
  // array grows by doubling if a case ever needs more.
  let dcap = Math.min(4096, n + m);
  let V = new Int32Array((dcap + 1) * (dcap + 1));
  V.fill(-1);

  // d = 0: the snake from the first lines (the sentinels stop it at
  // either text's end).
  let x = 0;
  let y = 0;
  while (a[x] === b[y]) {
    x++;
    y++;
  }
  V[0] = x;
  if (x === n && y === m) return x > 0 ? [{ kind: KEEP, count: x }] : [];

  let D = -1;
  let K = 0;
  outer: for (let d = 1; d <= n + m; d++) {
    if (d > dcap) {
      const nd = dcap * 2;
      const nV = new Int32Array((nd + 1) * (nd + 1));
      nV.fill(-1);
      nV.set(V);
      V = nV;
      dcap = nd;
    }
    const basePrev = (d - 1) * (d - 1);
    const baseCur = d * d;
    // Slide along both levels: diagonal k's insertion path is level d - 1
    // at index basePrev + k + d, its deletion path the same index two
    // steps back, so the deletion path of the next diagonal is the
    // insertion path of this one — one V read and one V write per step.
    // (At k = d the insertion index lands one past level d - 1, on a slot
    // of this level no step ever writes, which the fill left at -1.)
    let delPrev = -1;
    let idxR = basePrev;
    let idxW = baseCur;
    for (let k = -d; k <= d; k += 2, idxR += 2, idxW += 2) {
      const insPrev = V[idxR];
      // A move past the end of either text is no candidate.
      const canDel = delPrev >= 0 && delPrev < n;
      const canIns = insPrev >= 0 && insPrev - k <= m;
      if (!canDel && !canIns) {
        V[idxW] = -1;
        delPrev = insPrev;
        continue;
      }
      // The candidate further into the old text, and the deletion when
      // both reach one point (deletion reaches delPrev + 1, insertion
      // reaches insPrev, so the deletion wins ties).
      let nx = canDel && (!canIns || delPrev + 1 >= insPrev) ? delPrev + 1 : insPrev;
      let ny = nx - k;
      // Follow every run of lines equal in both as far as it goes. The
      // arrays carry a sentinel past their end (-1 and -2, never a real
      // line id), so one compare stops the run at either text's end.
      while (a[nx] === b[ny]) {
        nx++;
        ny++;
      }
      V[idxW] = nx;
      if (nx === n && ny === m) {
        D = d;
        K = k;
        break outer;
      }
      delPrev = insPrev;
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the stored points back, re-applying the forward choice at each
  // step. The runs are collected in reverse, then reversed and merged.
  const rev = [];
  let X = V[D * D + K + D];
  let Y = X - K;
  let k = K;
  for (let d = D; d >= 1; d--) {
    const basePrev = (d - 1) * (d - 1);
    const delPrev = k > -d ? V[basePrev + (k - 1) + (d - 1)] : -1;
    const insPrev = k < d ? V[basePrev + (k + 1) + (d - 1)] : -1;
    const canDel = delPrev >= 0 && delPrev < n;
    const canIns = insPrev >= 0 && insPrev - k <= m;
    let prevX;
    let prevY;
    if (canDel && (!canIns || delPrev + 1 >= insPrev)) {
      // The d-th edit deleted one old line, then a run of kept lines.
      prevX = delPrev;
      prevY = delPrev - (k - 1);
      const snake = X - (prevX + 1);
      if (snake > 0) rev.push({ kind: KEEP, count: snake });
      rev.push({ kind: DELETE, count: 1 });
      X = prevX;
      Y = prevY;
      k = k - 1;
    } else {
      // The d-th edit inserted one new line, then a run of kept lines.
      prevX = insPrev;
      prevY = insPrev - (k + 1);
      const snake = X - prevX;
      if (snake > 0) rev.push({ kind: KEEP, count: snake });
      rev.push({ kind: INSERT, count: 1 });
      X = prevX;
      Y = prevY;
      k = k + 1;
    }
  }
  // The d = 0 snake, from the first lines.
  if (X > 0) rev.push({ kind: KEEP, count: X });

  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.charCodeAt(line.length - 1) === 10 ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new (the header). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const strs = [];
  const aIds = tokenize(input.old, map, strs);
  const bIds = tokenize(input.new, map, strs);
  const n = aIds.length;
  const m = bIds.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  if (prefix < n - suffix || prefix < m - suffix) {
    const N = n - prefix - suffix;
    const M = m - prefix - suffix;
    // The middle region, with a sentinel past each end (-1 and -2, never
    // a real line id) so the search's snakes need no bounds checks.
    const aMid = new Int32Array(N + 1);
    aMid.set(aIds.subarray(prefix, n - suffix));
    aMid[N] = -1;
    const bMid = new Int32Array(M + 1);
    bMid.set(bIds.subarray(prefix, m - suffix));
    bMid[M] = -2;
    runs.push(...editRuns(aMid, bMid, N, M));
  }
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', strs[aIds[at]]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', strs[aIds[c.o + i]]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', strs[bIds[c.p + i]]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', strs[aIds[at]]));
  }
  return out.join('');
}
