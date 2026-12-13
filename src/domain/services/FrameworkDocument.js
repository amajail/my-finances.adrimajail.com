/**
 * FrameworkDocument (domain service, pure)
 *
 * The analysis instructions document is the single source of truth for the
 * portfolio framework: its prose AND its machine-readable allocation targets.
 * The targets live inside the document as ONE fenced block in §2:
 *
 *     ```json targets
 *     { "version": 1, "buckets": [ ... ], "concentrationCaps": [ ... ] }
 *     ```
 *
 * This module parses and validates such a document. It never touches storage
 * and never logs content (the document is private data — constitution §I).
 *
 * Validation rules (every save, including dry runs):
 *   - exactly one targets block, valid JSON, conforming to
 *     specs/010-structured-analysis-tables/contracts/allocation-targets.schema.json
 *     (checked by hand — no schema library dependency)
 *   - class targetPct values sum to 100 (±0.01)
 *   - bucket keys unique; class keys unique across all buckets
 *   - caps reference existing classKey / bucketKey; softPct <= hardPct;
 *     scope 'bucket' requires an existing bucketKey
 *   - the §2 markdown target table agrees with the block (class + percentage)
 *   - the H1 carries a version (`v3.3`, `v3.3.1`, …) and the first changelog
 *     line names that same version
 *   - the version is higher than the active one (unless restoring)
 *   - size cap (256 KB UTF-8)
 */

const crypto = require('crypto');

const MAX_BYTES = 262144;
const SUM_TOLERANCE = 0.01;

const ASSET_TYPES = ['stock', 'etf', 'cedear', 'bond', 'bopreal', 'lecap', 'on', 'deposit', 'cash'];
const BROKERS = ['galicia', 'iol', 'ibkr', 'bullmarket', 'cash'];

// ```json targets  …  ```  — fence on its own lines.
const TARGETS_BLOCK_RE = /^[ \t]*```json[ \t]+targets[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gm;
// Same block plus any blank lines right after it, for stripping from the prompt.
const TARGETS_BLOCK_STRIP_RE = /^[ \t]*```json[ \t]+targets[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*```[ \t]*(?:\r?\n[ \t]*)*(?=\r?\n|$)/gm;

/** CRLF → LF and trim: the form that is hashed and compared. */
function normalize(content) {
  return String(content ?? '').replace(/\r\n/g, '\n').trim();
}

/** sha256 (hex) of the normalized document. */
function hash(content) {
  return crypto.createHash('sha256').update(normalize(content), 'utf8').digest('hex');
}

/** True when the document contains at least one targets block. */
function hasTargetsBlock(content) {
  TARGETS_BLOCK_RE.lastIndex = 0;
  return TARGETS_BLOCK_RE.test(String(content ?? ''));
}

/**
 * Remove the targets block(s) so the model never pays tokens for the JSON —
 * it still sees the §2 table. Collapses the blank lines the removal leaves.
 */
function stripTargetsBlock(content) {
  const s = String(content ?? '');
  if (!hasTargetsBlock(s)) return s;
  return s.replace(TARGETS_BLOCK_STRIP_RE, '').replace(/\n{3,}/g, '\n\n');
}

/** Version from the first H1, e.g. "# Portfolio Framework v3.3 (2026-12)" → "3.3". */
function parseVersion(content) {
  const m = /^#[ \t]+[^\n]*?\bv(\d+(?:\.\d+)*)\b/m.exec(String(content ?? ''));
  return m ? m[1] : null;
}

/** Version named by the first "Changelog vX" occurrence. */
function parseChangelogVersion(content) {
  const m = /Changelog[ \t]+v(\d+(?:\.\d+)*)\b/.exec(String(content ?? ''));
  return m ? m[1] : null;
}

/** Numeric dotted-version compare: <0, 0, >0. "3.3" == "3.3.0". */
function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Canonical class-name form for §2 parity: case- and separator-insensitive. */
function canon(name) {
  return String(name ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Parse the §2 target table: rows of `| Bucket | Asset class | Target % |`.
 * The class name is the leading UPPER_SNAKE token of the class cell; the
 * percentage is the leading number of the target cell. Rows whose target cell
 * does not start with a number (e.g. "no target — earmarked") are skipped.
 * @returns {Array<{ className: string, targetPct: number }>|null} null when §2 or its table is absent
 */
function parseSection2Table(content) {
  const s = String(content ?? '').replace(/\r\n/g, '\n');
  const start = /^##[ \t]+2\.[^\n]*$/m.exec(s);
  if (!start) return null;
  const rest = s.slice(start.index + start[0].length);
  const next = /^##[ \t]+/m.exec(rest);
  const section = next ? rest.slice(0, next.index) : rest;

  const rows = [];
  let sawTable = false;
  for (const line of section.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('|')) continue;
    sawTable = true;
    const cells = t.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.length < 3) continue;
    if (/^:?-{2,}:?$/.test(cells[0])) continue; // separator row
    const cls = /^\**([A-Z][A-Z0-9_]*)\b/.exec(cells[1]);
    const pct = /^\**(\d+(?:\.\d+)?)\s*%/.exec(cells[2]);
    if (!cls || !pct) continue; // header row, or a row with no numeric target
    rows.push({ className: cls[1], targetPct: Number(pct[1]) });
  }
  return sawTable ? rows : null;
}

// ---------------------------------------------------------------------------
// Targets document validation (mirrors allocation-targets.schema.json)
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function checkString(v, path, min, max, errors) {
  if (typeof v !== 'string' || v.length < min || v.length > max) {
    errors.push({ field: path, message: `must be a string of ${min}..${max} characters` });
    return false;
  }
  return true;
}

function checkPct(v, path, errors) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) {
    errors.push({ field: path, message: 'must be a number between 0 and 100' });
    return false;
  }
  return true;
}

function checkNoExtraKeys(obj, allowed, path, errors) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) {
      errors.push({ field: path ? `${path}.${k}` : k, message: 'is not an allowed property' });
    }
  }
}

function checkEnumArray(v, path, allowedValues, itemCheck, errors) {
  if (!Array.isArray(v)) {
    errors.push({ field: path, message: 'must be an array' });
    return;
  }
  v.forEach((item, i) => {
    if (allowedValues) {
      if (!allowedValues.includes(item)) {
        errors.push({ field: `${path}[${i}]`, message: `must be one of: ${allowedValues.join(', ')}` });
      }
    } else if (itemCheck) {
      itemCheck(item, `${path}[${i}]`);
    }
  });
}

/**
 * Validate a parsed targets document.
 * @param {*} doc
 * @returns {Array<{field: string, message: string}>}
 */
function validateTargets(doc) {
  const errors = [];
  if (!isPlainObject(doc)) {
    return [{ field: 'targets', message: 'must be a JSON object' }];
  }
  checkNoExtraKeys(doc, ['version', 'buckets', 'concentrationCaps'], 'targets', errors);
  if (doc.version !== 1) {
    errors.push({ field: 'targets.version', message: 'must be 1' });
  }
  if (!Array.isArray(doc.buckets) || doc.buckets.length === 0) {
    errors.push({ field: 'targets.buckets', message: 'must be a non-empty array' });
    return errors;
  }

  const bucketKeys = new Set();
  const classKeys = new Set();
  let sum = 0;

  doc.buckets.forEach((b, bi) => {
    const bp = `targets.buckets[${bi}]`;
    if (!isPlainObject(b)) {
      errors.push({ field: bp, message: 'must be an object' });
      return;
    }
    checkNoExtraKeys(b, ['key', 'label', 'classes'], bp, errors);
    if (checkString(b.key, `${bp}.key`, 1, 40, errors)) {
      if (bucketKeys.has(b.key)) {
        errors.push({ field: `${bp}.key`, message: `duplicate bucket key "${b.key}"` });
      }
      bucketKeys.add(b.key);
    }
    checkString(b.label, `${bp}.label`, 1, 80, errors);
    if (!Array.isArray(b.classes) || b.classes.length === 0) {
      errors.push({ field: `${bp}.classes`, message: 'must be a non-empty array' });
      return;
    }
    b.classes.forEach((c, ci) => {
      const cp = `${bp}.classes[${ci}]`;
      if (!isPlainObject(c)) {
        errors.push({ field: cp, message: 'must be an object' });
        return;
      }
      checkNoExtraKeys(c, ['key', 'label', 'targetPct', 'membership'], cp, errors);
      if (checkString(c.key, `${cp}.key`, 1, 60, errors)) {
        if (classKeys.has(c.key)) {
          errors.push({ field: `${cp}.key`, message: `duplicate class key "${c.key}"` });
        }
        classKeys.add(c.key);
      }
      checkString(c.label, `${cp}.label`, 1, 80, errors);
      if (checkPct(c.targetPct, `${cp}.targetPct`, errors)) {
        sum += c.targetPct;
      }
      if (!isPlainObject(c.membership)) {
        errors.push({ field: `${cp}.membership`, message: 'must be an object' });
        return;
      }
      const m = c.membership;
      checkNoExtraKeys(m, ['assetTypes', 'symbols', 'brokers'], `${cp}.membership`, errors);
      if (m.assetTypes !== undefined) checkEnumArray(m.assetTypes, `${cp}.membership.assetTypes`, ASSET_TYPES, null, errors);
      if (m.brokers !== undefined) checkEnumArray(m.brokers, `${cp}.membership.brokers`, BROKERS, null, errors);
      if (m.symbols !== undefined) {
        checkEnumArray(m.symbols, `${cp}.membership.symbols`, null, (s, p) => checkString(s, p, 1, 32, errors), errors);
      }
    });
  });

  if (Math.abs(sum - 100) > SUM_TOLERANCE) {
    errors.push({
      field: 'targets.buckets',
      message: `class targetPct values must sum to 100 (got ${Number(sum.toFixed(4))})`,
    });
  }

  if (doc.concentrationCaps !== undefined) {
    if (!Array.isArray(doc.concentrationCaps)) {
      errors.push({ field: 'targets.concentrationCaps', message: 'must be an array' });
    } else {
      doc.concentrationCaps.forEach((cap, i) => {
        const p = `targets.concentrationCaps[${i}]`;
        if (!isPlainObject(cap)) {
          errors.push({ field: p, message: 'must be an object' });
          return;
        }
        checkNoExtraKeys(cap, ['label', 'scope', 'bucketKey', 'match', 'softPct', 'hardPct'], p, errors);
        checkString(cap.label, `${p}.label`, 1, 80, errors);
        if (!['portfolio', 'bucket'].includes(cap.scope)) {
          errors.push({ field: `${p}.scope`, message: 'must be one of: portfolio, bucket' });
        }
        if (cap.scope === 'bucket') {
          if (typeof cap.bucketKey !== 'string' || !bucketKeys.has(cap.bucketKey)) {
            errors.push({ field: `${p}.bucketKey`, message: 'scope "bucket" requires the key of an existing bucket' });
          }
        } else if (cap.bucketKey !== undefined && !bucketKeys.has(cap.bucketKey)) {
          errors.push({ field: `${p}.bucketKey`, message: `unknown bucket key "${cap.bucketKey}"` });
        }
        if (!isPlainObject(cap.match) || Object.keys(cap.match).length !== 1) {
          errors.push({ field: `${p}.match`, message: 'must name exactly one of: symbol, assetType, classKey, bucketKey' });
        } else {
          const [dim] = Object.keys(cap.match);
          const val = cap.match[dim];
          if (dim === 'symbol') {
            checkString(val, `${p}.match.symbol`, 1, 32, errors);
          } else if (dim === 'assetType') {
            if (!ASSET_TYPES.includes(val)) {
              errors.push({ field: `${p}.match.assetType`, message: `must be one of: ${ASSET_TYPES.join(', ')}` });
            }
          } else if (dim === 'classKey') {
            if (!classKeys.has(val)) {
              errors.push({ field: `${p}.match.classKey`, message: `unknown class key "${val}"` });
            }
          } else if (dim === 'bucketKey') {
            if (!bucketKeys.has(val)) {
              errors.push({ field: `${p}.match.bucketKey`, message: `unknown bucket key "${val}"` });
            }
          } else {
            errors.push({ field: `${p}.match.${dim}`, message: 'is not an allowed property' });
          }
        }
        const hasSoft = cap.softPct !== undefined;
        const hasHard = cap.hardPct !== undefined;
        if (!hasSoft && !hasHard) {
          errors.push({ field: p, message: 'needs softPct, hardPct, or both' });
        }
        const softOk = hasSoft && checkPct(cap.softPct, `${p}.softPct`, errors);
        const hardOk = hasHard && checkPct(cap.hardPct, `${p}.hardPct`, errors);
        if (softOk && hardOk && cap.softPct > cap.hardPct) {
          errors.push({ field: p, message: `softPct (${cap.softPct}) must not exceed hardPct (${cap.hardPct})` });
        }
      });
    }
  }

  return errors;
}

/**
 * Compare the §2 markdown table with the targets block. A class matches when
 * its block `key` or `label` equals the table's class name, ignoring case and
 * separators (so `ETF_US` matches `etf-us`). Table rows at 0% may be absent
 * from the block, and block classes at 0% may be absent from the table.
 */
function checkSection2Parity(tableRows, targets) {
  const errors = [];
  const blockClasses = [];
  for (const b of targets.buckets) {
    for (const c of b.classes) blockClasses.push(c);
  }
  const findClass = (name) => {
    const k = canon(name);
    return blockClasses.find((c) => canon(c.key) === k || canon(c.label) === k);
  };

  const matched = new Set();
  for (const row of tableRows) {
    const c = findClass(row.className);
    if (!c) {
      if (row.targetPct !== 0) {
        errors.push({ field: '§2', message: `table class ${row.className} (${row.targetPct}%) has no matching class in the targets block` });
      }
      continue;
    }
    matched.add(c);
    if (Math.abs(c.targetPct - row.targetPct) > SUM_TOLERANCE) {
      errors.push({
        field: '§2',
        message: `table says ${row.className} ${row.targetPct}% but the targets block says ${c.targetPct}%`,
      });
    }
  }
  for (const c of blockClasses) {
    if (!matched.has(c) && c.targetPct !== 0) {
      errors.push({ field: '§2', message: `targets block class "${c.key}" (${c.targetPct}%) is missing from the §2 table` });
    }
  }
  return errors;
}

/**
 * Parse and validate a framework document.
 *
 * @param {string} content
 * @param {Object} [options]
 * @param {string|null} [options.activeVersion] - Version of the active framework, if any.
 * @param {boolean} [options.allowOlderVersion=false] - True for restores.
 * @returns {{ valid: boolean, errors: Array<{field: string, message: string}>, version: string|null, targets: Object|null, sha256: string, bytes: number }}
 */
function validate(content, { activeVersion = null, allowOlderVersion = false } = {}) {
  const errors = [];
  const text = typeof content === 'string' ? content : '';
  const bytes = Buffer.byteLength(text, 'utf8');

  if (!text.trim()) {
    errors.push({ field: 'content', message: 'content is required' });
    return { valid: false, errors, version: null, targets: null, sha256: hash(text), bytes };
  }
  if (bytes > MAX_BYTES) {
    errors.push({ field: 'content', message: `exceeds ${MAX_BYTES} bytes (got ${bytes})` });
  }

  // Version + changelog.
  const version = parseVersion(text);
  if (!version) {
    errors.push({ field: 'version', message: 'the first H1 must carry a version, e.g. "# Portfolio Framework v3.3"' });
  } else {
    const changelog = parseChangelogVersion(text);
    if (!changelog) {
      errors.push({ field: 'changelog', message: `no changelog line found; add "Changelog v${version}" at the top` });
    } else if (compareVersions(changelog, version) !== 0) {
      errors.push({ field: 'changelog', message: `the first changelog line names v${changelog} but the H1 says v${version}` });
    }
    if (activeVersion && !allowOlderVersion && compareVersions(version, activeVersion) <= 0) {
      errors.push({ field: 'version', message: `v${version} must be higher than the active v${activeVersion}` });
    }
  }

  // Targets block.
  TARGETS_BLOCK_RE.lastIndex = 0;
  const blocks = [...text.matchAll(TARGETS_BLOCK_RE)];
  let targets = null;
  if (blocks.length === 0) {
    errors.push({ field: 'targets', message: 'missing the ```json targets block in §2' });
  } else if (blocks.length > 1) {
    errors.push({ field: 'targets', message: `found ${blocks.length} targets blocks; exactly one is allowed` });
  } else {
    try {
      targets = JSON.parse(blocks[0][1]);
    } catch (err) {
      errors.push({ field: 'targets', message: `targets block is not valid JSON: ${err.message}` });
    }
    if (targets !== null) {
      const targetErrors = validateTargets(targets);
      errors.push(...targetErrors);
      if (targetErrors.length === 0) {
        const rows = parseSection2Table(text);
        if (rows === null) {
          errors.push({ field: '§2', message: 'no "## 2." section with a target table found' });
        } else {
          errors.push(...checkSection2Parity(rows, targets));
        }
      } else {
        targets = null;
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    version,
    targets: errors.length === 0 ? targets : null,
    sha256: hash(text),
    bytes,
  };
}

module.exports = {
  MAX_BYTES,
  normalize,
  hash,
  hasTargetsBlock,
  stripTargetsBlock,
  parseVersion,
  parseChangelogVersion,
  compareVersions,
  parseSection2Table,
  validateTargets,
  checkSection2Parity,
  validate,
};
