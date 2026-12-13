/**
 * lineDiff — minimal unified line diff (LCS), no dependencies.
 *
 * Used to show the owner what a framework save would change before it is
 * applied. Output mirrors `diff -u` hunks (`@@ -a,b +c,d @@`, ` `/`-`/`+`
 * prefixed lines) without file headers.
 */

const MAX_CELLS = 25_000_000; // ~5000 × 5000 lines; beyond that, summarize.

function splitLines(s) {
  const t = String(s ?? '').replace(/\r\n/g, '\n');
  return t.length === 0 ? [] : t.split('\n');
}

/**
 * @param {string} before
 * @param {string} after
 * @param {Object} [options]
 * @param {number} [options.context=2] - Unchanged lines kept around each change.
 * @returns {{ added: number, removed: number, unified: string }}
 */
function lineDiff(before, after, { context = 2 } = {}) {
  const a = splitLines(before);
  const b = splitLines(after);
  const n = a.length;
  const m = b.length;

  if ((n + 1) * (m + 1) > MAX_CELLS) {
    return { added: m, removed: n, unified: `(documents too large to diff line by line: ${n} → ${m} lines)` };
  }

  // LCS lengths, suffix form: L[i][j] = LCS of a[i..], b[j..].
  const width = m + 1;
  const L = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      L[i * width + j] = a[i] === b[j]
        ? L[(i + 1) * width + j + 1] + 1
        : Math.max(L[(i + 1) * width + j], L[i * width + j + 1]);
    }
  }

  // Walk into an edit script: { op: ' '|'-'|'+', text, ai, bi }.
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ op: ' ', text: a[i], ai: i, bi: j });
      i += 1; j += 1;
    } else if (L[(i + 1) * width + j] >= L[i * width + j + 1]) {
      ops.push({ op: '-', text: a[i], ai: i, bi: j });
      i += 1;
    } else {
      ops.push({ op: '+', text: b[j], ai: i, bi: j });
      j += 1;
    }
  }
  while (i < n) { ops.push({ op: '-', text: a[i], ai: i, bi: j }); i += 1; }
  while (j < m) { ops.push({ op: '+', text: b[j], ai: i, bi: j }); j += 1; }

  let added = 0;
  let removed = 0;
  for (const o of ops) {
    if (o.op === '+') added += 1;
    else if (o.op === '-') removed += 1;
  }
  if (added === 0 && removed === 0) {
    return { added, removed, unified: '' };
  }

  // Group changes into hunks with `context` lines around them.
  const hunks = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k].op === ' ') { k += 1; continue; }
    let start = Math.max(0, k - context);
    let end = k;
    // Extend while the next change is within 2*context unchanged lines.
    for (;;) {
      while (end < ops.length && ops[end].op !== ' ') end += 1;
      let gap = 0;
      while (end + gap < ops.length && ops[end + gap].op === ' ') gap += 1;
      if (end + gap < ops.length && gap <= context * 2) {
        end += gap;
        continue;
      }
      end = Math.min(ops.length, end + context);
      break;
    }
    const slice = ops.slice(start, end);
    const aStart = slice[0].ai;
    const bStart = slice[0].bi;
    const aCount = slice.filter((o) => o.op !== '+').length;
    const bCount = slice.filter((o) => o.op !== '-').length;
    const header = `@@ -${aCount ? aStart + 1 : aStart},${aCount} +${bCount ? bStart + 1 : bStart},${bCount} @@`;
    hunks.push([header, ...slice.map((o) => `${o.op}${o.text}`)].join('\n'));
    k = end;
    start = end;
  }

  return { added, removed, unified: hunks.join('\n') };
}

module.exports = { lineDiff };
