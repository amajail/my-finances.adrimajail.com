/**
 * WeeklyAnalysis Entity
 *
 * One record per weekly run, keyed by the target Friday's date. Holds the
 * narrative body, run metadata (model, prompt version, token/cost telemetry),
 * the structured portfolio snapshot captured at run time (for next week's
 * delta inference), and either a `completed` payload or a `failed` reason.
 *
 * Immutable once constructed. Re-runs for the same date persist a NEW
 * WeeklyAnalysis instance that replaces the prior one wholesale.
 *
 * Feature: 002-weekly-rebalance-analysis (spec FR-019 + FR-019a).
 */

const { ValidationError } = require('../../shared/errors');

const STATUSES = ['completed', 'failed'];

/**
 * @typedef {Object} PortfolioSnapshotPosition
 * @property {string} broker
 * @property {string} assetType
 * @property {string} symbol
 * @property {number} quantity
 * @property {number} averageCost
 * @property {number|null} currentPrice
 * @property {string} currency
 * @property {number} valueUsd
 */

class WeeklyAnalysis {
  /**
   * @param {Object} data
   * @param {string} data.date - ISO YYYY-MM-DD (target Friday).
   * @param {string} data.status - 'completed' | 'failed'.
   * @param {string|Date} data.generatedAt - When the run started.
   * @param {string} data.modelUsed - e.g. 'claude-opus-4-7'.
   * @param {string} data.promptVersion - e.g. 'weekly-rebalance-v1'.
   * @param {string} [data.summary] - One-paragraph executive summary (required when completed).
   * @param {string} [data.markdownBody] - Full narrative (required when completed).
   * @param {number} [data.riesgoPaisBp]
   * @param {string} [data.riesgoPaisAsOf] - ISO YYYY-MM-DD.
   * @param {PortfolioSnapshotPosition[]} [data.portfolioSnapshot] - Default [].
   * @param {number} [data.tokensIn] - Default 0.
   * @param {number} [data.tokensOut] - Default 0.
   * @param {number} [data.costUsd] - Default 0.
   * @param {number} [data.durationMs] - Default 0.
   * @param {string} [data.errorMessage] - Required when status === 'failed'.
   * @param {string|null} [data.instructionsHistoryRowKey] - Feature 005: id of the
   *   InstructionsHistoryEntry whose content was the verbatim system prompt for
   *   this run. Null/absent for analyses produced before feature 005.
   * @param {string|null} [data.frameworkHistoryRowKey] - Feature 004 (legacy):
   *   id of the FrameworkHistoryEntry used by pre-005 analyses. Retained so old
   *   rows remain traceable; new runs leave it null and set
   *   instructionsHistoryRowKey instead.
   * @param {string|null} [data.frameworkVersion] - Framework version stamped on
   *   the instructions row this run used (null for unmanaged/older rows).
   * @param {string|null} [data.frameworkSha256] - sha256 of that document.
   * @param {string|null} [data.targetsFrameworkSha256] - sha256 stamped on the
   *   allocation-targets row this run loaded (equals frameworkSha256 when in sync).
   */
  constructor(data) {
    this._date = String(data.date || '').trim();
    this._status = String(data.status || '').trim();
    this._generatedAt = data.generatedAt ? new Date(data.generatedAt) : new Date();
    this._modelUsed = data.modelUsed || '';
    this._promptVersion = data.promptVersion || '';
    this._summary = data.summary || null;
    this._markdownBody = data.markdownBody || null;
    this._riesgoPaisBp = data.riesgoPaisBp !== undefined && data.riesgoPaisBp !== null
      ? parseInt(data.riesgoPaisBp, 10)
      : null;
    this._riesgoPaisAsOf = data.riesgoPaisAsOf || null;
    this._portfolioSnapshot = Array.isArray(data.portfolioSnapshot) ? data.portfolioSnapshot : [];
    this._tokensIn = data.tokensIn !== undefined ? Number(data.tokensIn) : 0;
    this._tokensOut = data.tokensOut !== undefined ? Number(data.tokensOut) : 0;
    this._costUsd = data.costUsd !== undefined ? Number(data.costUsd) : 0;
    this._durationMs = data.durationMs !== undefined ? Number(data.durationMs) : 0;
    this._errorMessage = data.errorMessage || null;
    this._instructionsHistoryRowKey = data.instructionsHistoryRowKey || null;
    this._frameworkHistoryRowKey = data.frameworkHistoryRowKey || null;
    this._frameworkVersion = data.frameworkVersion || null;
    this._frameworkSha256 = data.frameworkSha256 || null;
    this._targetsFrameworkSha256 = data.targetsFrameworkSha256 || null;
    // Feature 006: weekly context capture. All three are OPTIONAL — analyses
    // produced before the feature simply lack them (rendered "not recorded").
    this._macroContext = data.macroContext && typeof data.macroContext === 'object' && !Array.isArray(data.macroContext)
      ? data.macroContext
      : null;
    this._portfolioTotals = data.portfolioTotals && typeof data.portfolioTotals === 'object' && !Array.isArray(data.portfolioTotals)
      ? data.portfolioTotals
      : null;
    // null === "unknown" (no prior snapshot to diff). [] === "verified no
    // changes". A populated array === the week's changes. (FR-017.)
    this._positionChanges = Array.isArray(data.positionChanges) ? data.positionChanges : null;

    // Feature 010: structured analysis sections. All six are OPTIONAL — absent
    // (null) on pre-feature analyses and on runs that did not produce them.
    // Code-computed (from holdings + machine-readable targets):
    this._driftByBucket = Array.isArray(data.driftByBucket) ? data.driftByBucket : null;
    this._driftByAssetClass = Array.isArray(data.driftByAssetClass) ? data.driftByAssetClass : null;
    this._concentrationCaps = Array.isArray(data.concentrationCaps) ? data.concentrationCaps : null;
    // LLM-emitted (judgment):
    this._watchlist = Array.isArray(data.watchlist) ? data.watchlist : null;
    this._weekOverWeek = Array.isArray(data.weekOverWeek) ? data.weekOverWeek : null;
    // Legacy (pre-structured-amendments rows): { proposal, rationale }.
    this._frameworkAmendments = Array.isArray(data.frameworkAmendments) ? data.frameworkAmendments : null;
    // Structured FRAMEWORK AMENDMENTS: { rule, change, rationale, evidence }.
    // null on rows written before the field existed; [] = run returned none.
    this._amendments = Array.isArray(data.amendments) ? data.amendments : null;

    // Feature 012: deterministic macro week-over-week comparison. OPTIONAL —
    // null on the first run (no prior panel to diff) and on pre-feature rows.
    this._macroChanges = Array.isArray(data.macroChanges) ? data.macroChanges : null;

    // Feature 013: administrative / non-investable positions (computed value
    // <= 0 — zero/negative-value stubs). Excluded from drift/caps; surfaced as
    // their own section. [] when none and on pre-feature rows.
    this._administrativePositions = Array.isArray(data.administrativePositions) ? data.administrativePositions : [];

    // Feature 014: cross-broker duplicate-holdings groups (same underlying held
    // in 2+ (broker, assetType) placements). OPTIONAL — null on pre-feature rows
    // and when the column is absent; [] when computed but no duplicates.
    this._duplications = Array.isArray(data.duplications) ? data.duplications : null;

    // Feature 019: positions held at an owner-designated earmarked broker with
    // positive computed value — reserve capital excluded from invested-capital
    // reasoning. [] when none and on pre-feature rows (same convention as
    // administrativePositions, not null).
    this._earmarkedPositions = Array.isArray(data.earmarkedPositions) ? data.earmarkedPositions : [];

    // Feature 020: orders needing owner confirmation (stale or likely-filled).
    // [] when none and on pre-feature rows.
    this._confirmationItems = Array.isArray(data.confirmationItems) ? data.confirmationItems : [];

    // Feature 021: code-computed durations of the framework's "sustained Nd"
    // macro triggers. OPTIONAL — null on pre-feature rows and when not computed.
    this._sustainedTriggers = Array.isArray(data.sustainedTriggers) ? data.sustainedTriggers : null;

    this._validate();
    Object.freeze(this._portfolioSnapshot);
    if (this._macroContext) Object.freeze(this._macroContext);
    if (this._portfolioTotals) Object.freeze(this._portfolioTotals);
    if (this._positionChanges) Object.freeze(this._positionChanges);
    if (this._driftByBucket) Object.freeze(this._driftByBucket);
    if (this._driftByAssetClass) Object.freeze(this._driftByAssetClass);
    if (this._concentrationCaps) Object.freeze(this._concentrationCaps);
    if (this._watchlist) Object.freeze(this._watchlist);
    if (this._weekOverWeek) Object.freeze(this._weekOverWeek);
    if (this._frameworkAmendments) Object.freeze(this._frameworkAmendments);
    if (this._amendments) Object.freeze(this._amendments);
    if (this._macroChanges) Object.freeze(this._macroChanges);
    Object.freeze(this._administrativePositions);
    if (this._duplications) Object.freeze(this._duplications);
    Object.freeze(this._earmarkedPositions);
    Object.freeze(this._confirmationItems);
    if (this._sustainedTriggers) Object.freeze(this._sustainedTriggers);
    Object.freeze(this);
  }

  _validate() {
    const errors = [];

    if (!/^\d{4}-\d{2}-\d{2}$/.test(this._date)) {
      errors.push('date must be ISO YYYY-MM-DD');
    }
    if (!STATUSES.includes(this._status)) {
      errors.push(`status must be one of: ${STATUSES.join(', ')}`);
    }
    if (!this._modelUsed) {
      errors.push('modelUsed is required');
    }
    if (!this._promptVersion) {
      errors.push('promptVersion is required');
    }

    if (this._status === 'failed') {
      if (!this._errorMessage) {
        errors.push('errorMessage is required when status === "failed"');
      }
    } else if (this._status === 'completed') {
      if (!this._summary || this._summary.length < 20) {
        errors.push('summary is required (>= 20 chars) when status === "completed"');
      }
      if (!this._markdownBody || this._markdownBody.length < 200) {
        errors.push('markdownBody is required (>= 200 chars) when status === "completed"');
      }
    }

    for (const [field, value] of Object.entries({
      tokensIn: this._tokensIn,
      tokensOut: this._tokensOut,
      costUsd: this._costUsd,
      durationMs: this._durationMs,
    })) {
      if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
        errors.push(`${field} must be a non-negative number`);
      }
    }

    if (this._riesgoPaisBp !== null && (Number.isNaN(this._riesgoPaisBp) || this._riesgoPaisBp < 0)) {
      errors.push('riesgoPaisBp, if present, must be a non-negative integer');
    }

    // Feature 006: light validation — present-but-malformed is rejected; absent is fine.
    if (this._portfolioTotals !== null) {
      for (const f of ['totalUsd', 'totalArs', 'grandTotalUsd', 'unrealizedPnlUsd', 'unrealizedPnlArs']) {
        const v = this._portfolioTotals[f];
        if (v !== undefined && (typeof v !== 'number' || Number.isNaN(v))) {
          errors.push(`portfolioTotals.${f}, if present, must be a number`);
        }
      }
    }
    // Feature 020: each confirmation item needs an identity, a reason and a row pointer.
    for (const item of this._confirmationItems) {
      if (!item || typeof item !== 'object' || !item.symbol || !item.broker
        || !['stale', 'likely-filled'].includes(item.reason)
        || !/^\d{4}-\d{2}-\d{2}$/.test(String(item.lastDate || ''))
        || !Number.isInteger(item.lastIndex) || item.lastIndex < 0) {
        errors.push('each confirmationItem must have broker, symbol, reason in stale|likely-filled, lastDate (ISO) and lastIndex');
        break;
      }
    }
    if (this._positionChanges !== null) {
      for (const c of this._positionChanges) {
        if (!c || typeof c !== 'object' || !c.symbol || !['added', 'removed', 'increased', 'reduced'].includes(c.change)) {
          errors.push('each positionChange must have a symbol and change in added|removed|increased|reduced');
          break;
        }
      }
    }

    // Feature 010: light validation — present-but-malformed is rejected; absent
    // (null) and empty ([]) are both fine. Each entry must be a plain object.
    for (const [name, arr] of Object.entries({
      driftByBucket: this._driftByBucket,
      driftByAssetClass: this._driftByAssetClass,
      concentrationCaps: this._concentrationCaps,
      watchlist: this._watchlist,
      weekOverWeek: this._weekOverWeek,
      frameworkAmendments: this._frameworkAmendments,
      amendments: this._amendments,
      // Feature 012: same "present → array of objects, else reject" rule.
      macroChanges: this._macroChanges,
      // Feature 013: administrative positions — same rule ([] is fine).
      administrativePositions: this._administrativePositions,
      // Feature 014: duplicate-holdings groups — same rule.
      duplications: this._duplications,
      // Feature 019: earmarked positions — same rule ([] is fine).
      earmarkedPositions: this._earmarkedPositions,
      // Feature 020: confirmation items — same rule ([] is fine).
      confirmationItems: this._confirmationItems,
      // Feature 021: sustained-trigger rows — same rule (null is fine).
      sustainedTriggers: this._sustainedTriggers,
    })) {
      if (arr !== null) {
        for (const item of arr) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            errors.push(`each ${name} entry must be an object`);
            break;
          }
        }
      }
    }
    // Feature 021: each sustained-trigger row needs a known status, a whole-day
    // count and a boolean FIRED gate.
    if (this._sustainedTriggers !== null) {
      for (const row of this._sustainedTriggers) {
        if (!row || typeof row !== 'object'
          || !['met', 'building', 'not-satisfied', 'unknown', 'insufficient-history', 'not-evaluable'].includes(row.status)
          || !Number.isInteger(row.heldDays) || row.heldDays < 0
          || typeof row.durationMet !== 'boolean') {
          errors.push('each sustainedTrigger must have a known status, a non-negative integer heldDays and a boolean durationMet');
          break;
        }
      }
    }

    if (errors.length > 0) {
      throw new ValidationError(
        errors.join('; '),
        errors.map((m) => ({ field: 'weeklyAnalysis', message: m }))
      );
    }
  }

  get date() { return this._date; }
  get status() { return this._status; }
  get generatedAt() { return this._generatedAt; }
  get modelUsed() { return this._modelUsed; }
  get promptVersion() { return this._promptVersion; }
  get summary() { return this._summary; }
  get markdownBody() { return this._markdownBody; }
  get riesgoPaisBp() { return this._riesgoPaisBp; }
  get riesgoPaisAsOf() { return this._riesgoPaisAsOf; }
  get portfolioSnapshot() { return this._portfolioSnapshot; }
  get tokensIn() { return this._tokensIn; }
  get tokensOut() { return this._tokensOut; }
  get costUsd() { return this._costUsd; }
  get durationMs() { return this._durationMs; }
  get errorMessage() { return this._errorMessage; }
  get instructionsHistoryRowKey() { return this._instructionsHistoryRowKey; }
  get frameworkHistoryRowKey() { return this._frameworkHistoryRowKey; }
  get frameworkVersion() { return this._frameworkVersion; }
  get frameworkSha256() { return this._frameworkSha256; }
  get targetsFrameworkSha256() { return this._targetsFrameworkSha256; }
  get macroContext() { return this._macroContext; }
  get portfolioTotals() { return this._portfolioTotals; }
  get positionChanges() { return this._positionChanges; }
  get driftByBucket() { return this._driftByBucket; }
  get driftByAssetClass() { return this._driftByAssetClass; }
  get concentrationCaps() { return this._concentrationCaps; }
  get watchlist() { return this._watchlist; }
  get weekOverWeek() { return this._weekOverWeek; }
  get frameworkAmendments() { return this._frameworkAmendments; }
  get amendments() { return this._amendments; }

  /**
   * Amendments in the structured shape for readers (MCP, API). Rows saved
   * before the structured field map their legacy { proposal, rationale } list
   * to { rule: null, change, rationale, evidence: null }. [] when none.
   * @param {{amendments?: Array|null, frameworkAmendments?: Array|null}} analysis
   * @returns {Array<{rule:string|null, change:string, rationale:string, evidence:string|null}>}
   */
  static amendmentsForDisplay(analysis) {
    const a = analysis || {};
    if (Array.isArray(a.amendments)) return a.amendments;
    if (Array.isArray(a.frameworkAmendments)) {
      return a.frameworkAmendments.map((x) => ({
        rule: null,
        change: x.proposal,
        rationale: x.rationale,
        evidence: null,
      }));
    }
    return [];
  }
  get macroChanges() { return this._macroChanges; }
  get administrativePositions() { return this._administrativePositions; }
  get duplications() { return this._duplications; }
  get earmarkedPositions() { return this._earmarkedPositions; }
  get confirmationItems() { return this._confirmationItems; }
  get sustainedTriggers() { return this._sustainedTriggers; }

  isCompleted() { return this._status === 'completed'; }
  isFailed() { return this._status === 'failed'; }

  /**
   * @returns {{ partitionKey: string, rowKey: string }}
   */
  static id(date) {
    return { partitionKey: 'weekly', rowKey: date };
  }

  toJSON() {
    return {
      date: this._date,
      status: this._status,
      generatedAt: this._generatedAt instanceof Date ? this._generatedAt.toISOString() : this._generatedAt,
      modelUsed: this._modelUsed,
      promptVersion: this._promptVersion,
      summary: this._summary,
      markdownBody: this._markdownBody,
      riesgoPaisBp: this._riesgoPaisBp,
      riesgoPaisAsOf: this._riesgoPaisAsOf,
      portfolioSnapshot: this._portfolioSnapshot,
      tokensIn: this._tokensIn,
      tokensOut: this._tokensOut,
      costUsd: this._costUsd,
      durationMs: this._durationMs,
      errorMessage: this._errorMessage,
      instructionsHistoryRowKey: this._instructionsHistoryRowKey,
      frameworkHistoryRowKey: this._frameworkHistoryRowKey,
      frameworkVersion: this._frameworkVersion,
      frameworkSha256: this._frameworkSha256,
      targetsFrameworkSha256: this._targetsFrameworkSha256,
      macroContext: this._macroContext,
      portfolioTotals: this._portfolioTotals,
      positionChanges: this._positionChanges,
      driftByBucket: this._driftByBucket,
      driftByAssetClass: this._driftByAssetClass,
      concentrationCaps: this._concentrationCaps,
      watchlist: this._watchlist,
      weekOverWeek: this._weekOverWeek,
      frameworkAmendments: this._frameworkAmendments,
      amendments: this._amendments,
      macroChanges: this._macroChanges,
      administrativePositions: this._administrativePositions,
      duplications: this._duplications,
      earmarkedPositions: this._earmarkedPositions,
      confirmationItems: this._confirmationItems,
      sustainedTriggers: this._sustainedTriggers,
    };
  }

  static fromJSON(data) {
    return new WeeklyAnalysis(data);
  }
}

module.exports = WeeklyAnalysis;
