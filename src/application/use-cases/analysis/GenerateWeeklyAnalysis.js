/**
 * GenerateWeeklyAnalysis Use Case
 *
 * The orchestrator for the weekly rebalance analysis (feature 002, extended by
 * features 004 and 005). Reads the configured model / cost caps from settings;
 * assembles the inputs (current portfolio, prior week's analysis + snapshot,
 * current riesgo país); reads the active instructions document and uses it
 * VERBATIM as the AI system prompt (feature 005 — no template file, no token
 * substitution); calls the LLM via ILLMClient; constructs a WeeklyAnalysis +
 * SuggestedOrder[] from the result; persists via IAnalysisRepository.
 *
 * Failure handling (US3 in spec 002):
 *   - Riesgo-país unreachable, instructions not configured, cost cap exceeded,
 *     LLM SDK error, or LLM schema validation failure → persist a `failed`
 *     WeeklyAnalysis row with a sanitized errorMessage. The snapshot is
 *     included if the portfolio was already assembled before the failure.
 *
 * Reuses GetPortfolioSummary (feature 001) for the portfolio + MEP + price
 * inputs. NEVER logs the prompt body or response body (FR-026 / FR-029).
 */

const UseCase = require('../UseCase');
const WeeklyAnalysis = require('../../../domain/entities/WeeklyAnalysis');
const SuggestedOrder = require('../../../domain/entities/SuggestedOrder');
const PositionChangeCalculator = require('../../../domain/services/PositionChangeCalculator');
const MacroChangeCalculator = require('../../../domain/services/MacroChangeCalculator');
const SustainedTriggerEvaluator = require('../../../domain/services/SustainedTriggerEvaluator');
const PendingOrderTracker = require('../../../domain/services/PendingOrderTracker');
const AmendmentConsistencyChecker = require('../../../domain/services/AmendmentConsistencyChecker');
const DuplicateHoldingsDetector = require('../../../domain/services/DuplicateHoldingsDetector');
const AllocationDriftCalculator = require('../../../domain/services/AllocationDriftCalculator');
const { buildSystemPrompt } = require('./prompts/guardrails');
const FrameworkDocument = require('../../../domain/services/FrameworkDocument');
const logger = require('../../../shared/logging');
const {
  CostCapExceededError,
  LLMSchemaValidationError,
  LLMTruncationError,
  LLMRequestError,
} = require('../../../infrastructure/llm/AnthropicLLMClient');

// The runtime copy of the submit_analysis tool schema lives here in src/ so
// production never depends on the specs/ tree being deployed. The original at
// specs/002-weekly-rebalance-analysis/contracts/submit-analysis-tool.json
// stays as documentation; schema changes must land in BOTH copies.
const TOOL_SCHEMA = require('./submit-analysis-tool.json');

// Feature 005 retired the `analysis.promptVersion` template-file selector
// (FR-019). The instructions document is now the single source of the system
// prompt; analyses are traced by their instructions-version reference. This
// constant is stamped on every row purely to satisfy WeeklyAnalysis's required
// `promptVersion` field and to mark which prompt-assembly regime produced it.
// Feature 010 (FR-014): the effective prompt is now preamble ⊕ body; the marker
// records that the fixed guardrail preamble was applied for this run.
// guardrail-v2: required-section names are no longer hardcoded in the preamble —
// the instructions document defines its own output sections (framework v3.1 §9).
const INSTRUCTIONS_PROMPT_VERSION = 'editable-instructions-v1+guardrail-v2';

const DEFAULTS = {
  model: 'claude-opus-5-5',
  maxInputTokens: 80000,
  maxOutputTokens: 8000,
  // Feature 019: comma-separated broker ids holding earmarked (non-investable)
  // reserve capital. Today's single reserve broker.
  earmarkedBrokers: 'cash',
};

class GenerateWeeklyAnalysis extends UseCase {
  /**
   * @param {Object} deps
   * @param {IAnalysisRepository}     deps.analysisRepository
   * @param {ILLMClient}              deps.llmClient
   * @param {IMacroContextProvider}   deps.macroContextProvider - Feature 006.
   *   Fans out to the 9 macro sources; resilient (riesgo país no longer fatal).
   * @param {Object}                  deps.getPortfolioSummary - GetPortfolioSummary use-case instance
   * @param {ISettingsRepository}     deps.settingsRepository
   * @param {IInstructionsRepository} deps.instructionsRepository - Feature 005.
   *   The active instructions document is read here (content + historyRowKey in
   *   a single call) and used VERBATIM as the system prompt. The historyRowKey
   *   is snapshotted at run start (FR-012) and stamped onto the analysis row so
   *   it links to the exact instructions version that produced it (FR-013).
   * @param {Function}                [deps.clock]      - () => Date (injectable for tests)
   * @param {Object}                  [deps.toolSchema] - override for tests
   */
  constructor({
    analysisRepository,
    llmClient,
    macroContextProvider,
    getPortfolioSummary,
    settingsRepository,
    instructionsRepository,
    allocationTargetsRepository = null,
    getCalendarEvents = null,
    clock = () => new Date(),
    toolSchema = TOOL_SCHEMA,
    requireManagedFramework = false,
  }) {
    super();
    this._analysisRepository = analysisRepository;
    this._llmClient = llmClient;
    // Feature 006: the macro orchestrator (riesgo país is now one of nine
    // indicators, and a source failure no longer aborts the run).
    this._macroContextProvider = macroContextProvider;
    this._getPortfolioSummary = getPortfolioSummary;
    this._settingsRepository = settingsRepository;
    this._instructionsRepository = instructionsRepository;
    // Feature 010: optional — when absent (or no targets row), the code-computed
    // drift/cap sections are simply omitted (FR-001a).
    this._allocationTargetsRepository = allocationTargetsRepository;
    // Feature 017: optional — when absent (or failing), the upcoming-events
    // prompt block is simply omitted; the run never depends on it.
    this._getCalendarEvents = getCalendarEvents;
    this._clock = clock;
    this._toolSchema = toolSchema;
    // When true (production wiring), a run refuses unmanaged instructions:
    // the instructions must come from a SaveFramework save. Off by default so
    // unit tests can drive the pipeline with plain prose fixtures.
    this._requireManagedFramework = requireManagedFramework;
  }

  /**
   * @param {Object} [input]
   * @param {string} [input.targetDate] - ISO YYYY-MM-DD; defaults to today (in clock TZ).
   * @returns {Promise<WeeklyAnalysis>}
   */
  async execute(input = {}) {
    const startedAt = this._clock();
    const targetDate = input.targetDate || this._toIsoDate(startedAt);

    // 0. Freeze guard (feature 007, FR-004): if any order for this date has been
    //    marked with an execution status, the week is frozen — skip the run
    //    entirely (no LLM, no overwrite) and return the existing analysis so the
    //    recorded statuses are preserved. Normal weekly cadence is unaffected
    //    (each Friday is a new, unmarked date).
    try {
      if (await this._analysisRepository.hasMarkedOrders(targetDate)) {
        const existing = await this._analysisRepository.getByDate(targetDate);
        if (existing && existing.analysis) {
          logger.info('GenerateWeeklyAnalysis: skipped — week is frozen (orders marked)', {
            date: targetDate,
          });
          return existing.analysis;
        }
      }
    } catch (err) {
      // Fail closed: proceeding on a transient storage error would re-run the
      // analysis and overwrite the recorded execution statuses (destructive).
      // Nothing has been spent or written yet, so abort and let the caller retry.
      logger.error('GenerateWeeklyAnalysis: freeze-guard check failed; aborting run', {
        date: targetDate, errorType: err && err.name,
      });
      throw new Error(`freeze-guard check failed for ${targetDate}: ${err && err.message ? err.message : String(err)}`);
    }

    // 1. Load settings (with defaults if missing). promptVersion is retired
    //    (feature 005, FR-019) — the instructions document is the system prompt.
    const [model, maxInputTokens, maxOutputTokens, earmarkedBrokersRaw] = await Promise.all([
      this._getSetting('analysis.model', DEFAULTS.model),
      this._getSettingNumber('analysis.maxInputTokens', DEFAULTS.maxInputTokens),
      this._getSettingNumber('analysis.maxOutputTokens', DEFAULTS.maxOutputTokens),
      this._getSetting('analysis.earmarkedBrokers', DEFAULTS.earmarkedBrokers),
    ]);
    // Feature 019: comma-separated broker ids. `_getSetting` treats a stored
    // empty string the same as "unset" (falls back to the default) — a quirk of
    // the underlying settings repository, which collapses both to null at the
    // storage layer. To fully disable earmarking, set the value to a single
    // space (`" "`): it survives storage as truthy, then trims/filters here to
    // an empty broker list.
    const earmarkedBrokers = earmarkedBrokersRaw
      .split(',')
      .map((b) => b.trim())
      .filter(Boolean);
    const earmarkedBrokerSet = new Set(earmarkedBrokers);

    // Buffers we may need to persist even on failure paths.
    let portfolioSnapshot = [];
    // Feature 013: positions whose computed value is <= 0 (zero OR negative) —
    // legacy/tokenized stubs with no recoverable price. Classified administrative
    // and excluded from drift/caps; surfaced as their own section. [] = none.
    let administrativePositions = [];
    // Feature 019: positions held at an earmarked broker with positive value —
    // reserve capital excluded from invested-capital reasoning, reported as its
    // own separate section. [] = none.
    let earmarkedPositions = [];
    let portfolioSummary = null;
    // Feature 006 capture buffers — preserved on failure paths too (FR-014).
    let macroContext = null;
    let macroUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    let portfolioTotals = null;
    let positionChanges = null;
    // Feature 012: deterministic macro week-over-week (null = no prior panel).
    let macroChanges = null;
    // Feature 021: code-computed durations of the "sustained Nd" macro triggers.
    let sustainedTriggers = null;
    // Feature 014: cross-broker duplicate-holdings groups (null until computed).
    let duplications = null;
    let riesgoPaisBp = null;
    let riesgoPaisAsOf = null;
    // Feature 010 code-computed sections (null = targets unavailable → omitted).
    let driftByBucket = null;
    let driftByAssetClass = null;
    let concentrationCaps = null;
    // Feature 005: captured at the moment we read the instructions document,
    // then stamped onto every WeeklyAnalysis written by this run
    // (snapshot-at-start, FR-012).
    let instructionsHistoryRowKey = null;
    // Framework version stamp: what the instructions row and the targets row
    // each claim to be. Stamped on every row this run writes.
    const frameworkStamp = { frameworkVersion: null, frameworkSha256: null, targetsFrameworkSha256: null };

    try {
      // 2. Current portfolio + run-time totals (Feature 006, FR-012/FR-013).
      portfolioSummary = await this._getPortfolioSummary.execute({});
      portfolioSnapshot = this._snapshotFromSummary(portfolioSummary);
      portfolioTotals = this._totalsFromSummary(portfolioSummary);

      // 2b. Degraded-FX refusal (Slice D). When the MEP provider is down the
      //     summary carries fxDegraded: ARS valueUsd is null, so every
      //     USD-derived deterministic input to the analysis (investable /
      //     administrative / earmarked partitioning, drift, caps, position
      //     changes) would silently misclassify ARS holdings as worthless.
      //     No caveat can rescue an analysis built on those inputs, so the
      //     run refuses before spending macro or LLM tokens and persists a
      //     failed row that names the outage.
      if (portfolioSummary && portfolioSummary.fxDegraded) {
        // Earmarked is checked first and needs value > 0, so a positive USD
        // reserve is classified correctly even with ARS values unavailable;
        // keeping it on the failed row avoids a spurious reserve step in the
        // dashboard chart. Administrative is left empty (null ARS values would
        // misclassify as worthless).
        return await this._persistFailed({
          targetDate,
          startedAt,
          model,
          portfolioSnapshot,
          earmarkedPositions: portfolioSnapshot.filter(
            (p) => earmarkedBrokerSet.has(p.broker) && (Number(p.valueUsd) || 0) > 0
          ),
          portfolioTotals,
          errorMessage: `FX degraded: MEP rate unavailable (${portfolioSummary.fxError || 'unknown provider error'}) — refusing to analyze with unreliable ARS→USD figures`,
        });
      }

      // Feature 013/019: partition the snapshot once, three ways, evaluated in
      // this order per position: (1) earmarked — held at an owner-designated
      // earmarked broker AND computed value > 0 — checked FIRST so a price
      // outage never misclassifies a real reserve as a worthless legacy stub
      // (FR-006); (2) administrative (non-investable) — computed value <= 0,
      // zero OR negative, for every remaining position (unchanged from feature
      // 013; a zero/negative-value position at an earmarked broker still lands
      // here, never in earmarked); (3) investable — everything else. This is
      // NOT keyed off a null price: cash/deposit can have a null price but a
      // real positive value and MUST stay investable (FR-005 of feature 013).
      // Only the investable set feeds the allocation-drift / concentration-cap
      // / duplicate-holdings / position-change computations; excluded positions
      // contribute 0 USD, so no value-bearing percentage changes.
      const investableSnapshot = [];
      administrativePositions = [];
      earmarkedPositions = [];
      for (const p of portfolioSnapshot) {
        const value = Number(p.valueUsd) || 0;
        if (earmarkedBrokerSet.has(p.broker) && value > 0) {
          earmarkedPositions.push(p);
        } else if (value <= 0) {
          administrativePositions.push(p);
        } else {
          investableSnapshot.push(p);
        }
      }

      // Feature 014: deterministic cross-broker duplicate-holdings detection over
      // the investable set (stateless — no prior needed; [] when none).
      duplications = DuplicateHoldingsDetector.detect(investableSnapshot);

      // Feature 010: code-computed bucket / asset-class drift from the holdings
      // snapshot + machine-readable targets. Resilient — a missing targets row
      // or any read error leaves the sections null (omitted), never fatal
      // (FR-001a / Edge: targets unavailable). Feature 013: investable set only.
      if (this._allocationTargetsRepository) {
        try {
          const targets = await this._allocationTargetsRepository.getActive();
          frameworkStamp.targetsFrameworkSha256 = targets && targets.framework && targets.framework.sha256
            ? targets.framework.sha256
            : null;
          const drift = AllocationDriftCalculator.computeDrift(investableSnapshot, targets);
          if (drift) {
            driftByBucket = drift.driftByBucket;
            driftByAssetClass = drift.driftByAssetClass;
          }
          concentrationCaps = AllocationDriftCalculator.computeConcentrationCaps(investableSnapshot, targets);
        } catch (driftErr) {
          logger.warn('Allocation drift/cap computation failed; omitting code-computed sections', driftErr);
        }
      }

      // 3. Previous week's analysis (loaded before macro so we can thread the
      //    prior IMF reading for carry-forward and the prior snapshot for the
      //    position diff).
      const previousAnalysis = await this._loadPreviousAnalysis(targetDate);

      // 3b. Exact week-over-week position changes (Feature 006, FR-015..FR-017).
      //     null when there is no prior snapshot to diff (unknown / first run).
      //     Feature 013: diff investable-vs-investable so administrative stubs
      //     (value <= 0) don't surface as spurious add/remove rows. Feature 019:
      //     also exclude earmarked-broker positions from the prior side, so the
      //     reserve's presence, absence, or value change never surfaces as a
      //     position-change entry (FR-005). The prior snapshot is filtered the
      //     same way as the current one for a like-for-like comparison.
      const priorSnapshot = previousAnalysis && Array.isArray(previousAnalysis.portfolioSnapshot) && previousAnalysis.portfolioSnapshot.length > 0
        ? previousAnalysis.portfolioSnapshot.filter((p) => (Number(p.valueUsd) || 0) > 0 && !earmarkedBrokerSet.has(p.broker))
        : null;
      positionChanges = PositionChangeCalculator.diff(priorSnapshot, investableSnapshot);

      // 3c. Feature 020: orders still pending from earlier weeks, with age. The
      //     chains drive both the model input and the deterministic post-filter
      //     below (stale / likely-filled orders are never re-issued as normal).
      const priorWeeks = await this._loadPriorWeeksForOrders(targetDate);
      const pendingChains = PendingOrderTracker.build({
        targetDate,
        analyses: priorWeeks,
        currentPositionChanges: positionChanges,
      });
      const confirmationItems = PendingOrderTracker.confirmationItems(pendingChains);

      // 4. Macro context panel (Feature 006, FR-001..FR-011). Resilient: a
      //    failing source becomes available:false and the run proceeds — riesgo
      //    país included (no longer fatal).
      const priorImf = previousAnalysis && previousAnalysis.macroContext && previousAnalysis.macroContext.imfReviewStatus
        ? previousAnalysis.macroContext.imfReviewStatus
        : null;
      const priorImfReading = priorImf && priorImf.available
        ? { value: priorImf.value, asOf: priorImf.asOf }
        : null;
      const macroResult = await this._macroContextProvider.getLatest({ priorImfReading });
      macroContext = macroResult.readings;
      macroUsage = macroResult.usage || macroUsage;

      // 4b. Deterministic macro week-over-week (Feature 012): compare the prior
      //     analysis's macro panel against this run's. null when there is no
      //     prior analysis (first run); indicators missing/unavailable on either
      //     side are skipped by the calculator.
      macroChanges = MacroChangeCalculator.diff(
        previousAnalysis ? previousAnalysis.macroContext : null,
        macroContext
      );
      // 4c. Feature 021: how long each "sustained Nd" framework trigger has held,
      //     from prior analyses' stored macro panels. Computed in code so the
      //     model only reads the result; unavailable weeks are unknown, not breaks.
      const priorMacroHistory = await this._loadPriorMacroHistory(targetDate);
      sustainedTriggers = SustainedTriggerEvaluator.evaluate({
        currentMacro: macroContext,
        priorAnalyses: priorMacroHistory,
        targetDate,
      });
      // Mirror riesgo país onto the legacy columns for backward compat (FR-011).
      const rp = macroContext.riesgoPais;
      riesgoPaisBp = rp && rp.available && typeof rp.value === 'number' ? rp.value : null;
      riesgoPaisAsOf = rp && rp.available ? rp.asOf : null;

      // 5. Active instructions document (feature 005). This is the COMPLETE AI
      //    system prompt — the former fixed instructions merged with the
      //    owner's framework — edited as one document and used verbatim. It
      //    lives in settings (never in git). We read content + historyRowKey in
      //    a single call so the resulting analysis row links to the exact
      //    instructions version that produced it (FR-012/FR-013).
      const active = await this._instructionsRepository.getActive();
      const instructionsContent = active && typeof active.content === 'string' ? active.content : '';
      instructionsHistoryRowKey = active ? (active.historyRowKey || null) : null;
      frameworkStamp.frameworkVersion = active ? (active.frameworkVersion || null) : null;
      frameworkStamp.frameworkSha256 = active ? (active.frameworkSha256 || null) : null;
      if (!instructionsContent.trim()) {
        return await this._persistFailed({
          targetDate,
          startedAt,
          model,
          portfolioSnapshot,
          administrativePositions,
          earmarkedPositions,
          duplications,
          macroContext,
          macroUsage,
          portfolioTotals,
          positionChanges,
          macroChanges,
          sustainedTriggers,
          riesgoPaisBp,
          riesgoPaisAsOf,
          instructionsHistoryRowKey,
          frameworkStamp,
          errorMessage: 'instructions not configured: save an active instructions document in the dashboard (Instructions) before running the analysis',
        });
      }

      // 5a. Managed-framework guard. In production the instructions must carry
      //     a framework stamp (written only by SaveFramework); a document without
      //     one has bypassed validation, so refuse before the model call.
      if (this._requireManagedFramework && !frameworkStamp.frameworkSha256) {
        return await this._persistFailed({
          targetDate,
          startedAt,
          model,
          portfolioSnapshot,
          administrativePositions,
          earmarkedPositions,
          duplications,
          macroContext,
          macroUsage,
          portfolioTotals,
          positionChanges,
          macroChanges,
          sustainedTriggers,
          riesgoPaisBp,
          riesgoPaisAsOf,
          instructionsHistoryRowKey,
          frameworkStamp,
          errorMessage: 'framework not managed: the active instructions carry no framework stamp; save the framework with save_framework (or PUT /api/framework) before running the analysis',
        });
      }

      // 5b. Framework sync guard. Once the instructions row is framework-managed
      //     (stamped with a hash), the targets row MUST carry the same hash:
      //     otherwise the model would read one version of the rules while drift
      //     is measured against another. Refuse before the analysis model call.
      if (frameworkStamp.frameworkSha256
          && frameworkStamp.frameworkSha256 !== frameworkStamp.targetsFrameworkSha256) {
        const short = (h) => (h ? h.slice(0, 12) : 'none');
        return await this._persistFailed({
          targetDate,
          startedAt,
          model,
          portfolioSnapshot,
          administrativePositions,
          earmarkedPositions,
          duplications,
          macroContext,
          macroUsage,
          portfolioTotals,
          positionChanges,
          macroChanges,
          sustainedTriggers,
          riesgoPaisBp,
          riesgoPaisAsOf,
          instructionsHistoryRowKey,
          frameworkStamp,
          errorMessage: `framework out of sync: instructions are v${frameworkStamp.frameworkVersion} (${short(frameworkStamp.frameworkSha256)}) but allocation targets are ${short(frameworkStamp.targetsFrameworkSha256)}; re-save the framework to realign them`,
        });
      }

      // Feature 017 (FR-005): upcoming maturities/dividends inside the 28-day
      // look-ahead so suggestions anticipate incoming cash. Optional and
      // resilient — absent dep or any failure just omits the block.
      let upcomingEvents = null;
      if (this._getCalendarEvents) {
        try {
          const calendar = await this._getCalendarEvents.execute({ days: 28 });
          if (calendar && Array.isArray(calendar.events) && calendar.events.length > 0) {
            upcomingEvents = calendar.events.map((e) => ({
              type: e.type,
              date: e.date,
              daysUntil: e.daysUntil,
              symbol: e.symbol,
              broker: e.broker,
              amountUsd: e.amountUsd,
            }));
          }
        } catch (calErr) {
          logger.warn('Upcoming-events lookup failed; omitting prompt block', { errorType: calErr && calErr.name });
        }
      }

      // 6. Assemble the prompt. Feature 010 (FR-014): the effective system
      //    prompt is the fixed guardrail preamble followed by the owner-edited
      //    instructions body (preamble ⊕ body). The body is still used verbatim;
      //    live data is delivered separately in the user message, unchanged.
      //    The ```json targets block is stripped: the code already computes
      //    drift from it, and the model still sees the §2 table.
      const systemPrompt = buildSystemPrompt(FrameworkDocument.stripTargetsBlock(instructionsContent));
      const userMessage = this._buildUserMessage({
        generatedAt: startedAt.toISOString(),
        portfolioSummary,
        previousAnalysis,
        macroContext,
        portfolioTotals,
        positionChanges,
        administrativePositions,
        earmarkedPositions,
        duplications,
        concentrationCaps,
        upcomingEvents,
        pendingChains,
        sustainedTriggers,
      });

      const capturedBase = {
        targetDate, startedAt, model, portfolioSnapshot, administrativePositions, earmarkedPositions, duplications,
        macroContext, macroUsage, portfolioTotals, positionChanges, macroChanges, sustainedTriggers,
        riesgoPaisBp, riesgoPaisAsOf, instructionsHistoryRowKey, frameworkStamp,
      };

      // 6. Call the LLM. The privacy boundary lives inside this method.
      let llmResult;
      try {
        llmResult = await this._llmClient.submitAnalysis({
          systemPrompt,
          userMessage,
          toolSchema: this._toolSchema,
          model,
          maxInputTokens,
          maxOutputTokens,
        });
      } catch (err) {
        // Feature 006: all capture buffers ride onto the failed row (FR-014).
        // The failed submit call's own usage (attached by the client, summed
        // across retries) rides along too, so the row can answer "did we hit
        // the output cap?" — the 2026-08-14 failure was undiagnosable without it.
        const llmUsage = err && err.usage ? err.usage : null;
        const llmDetail = llmUsage
          ? ` [attempts=${err.attempts || 1}, stop_reason=${err.stopReason || 'n/a'}, tokensOut=${llmUsage.outputTokens}]`
          : '';
        const captured = { ...capturedBase, llmUsage };
        if (err instanceof CostCapExceededError) {
          return await this._persistFailed({ ...captured, errorMessage: `cost cap exceeded: ${err.message}` });
        }
        if (err instanceof LLMTruncationError) {
          return await this._persistFailed({ ...captured, errorMessage: `LLM output truncated: ${err.message}${llmDetail}` });
        }
        if (err instanceof LLMSchemaValidationError) {
          return await this._persistFailed({ ...captured, errorMessage: `tool_use schema validation failed: ${err.message}${llmDetail}` });
        }
        if (err instanceof LLMRequestError) {
          const sanitized = err.sanitized || { message: err.message };
          return await this._persistFailed({ ...captured, errorMessage: `LLM request failed: ${sanitized.message}` });
        }
        // Unknown failure mode — persist failed, then re-throw for surface visibility.
        const errType = err && err.name ? err.name : 'Error';
        const errMsg = err && err.message ? err.message : String(err);
        await this._persistFailed({ ...captured, errorMessage: `unexpected error: ${errType}: ${errMsg}` });
        throw err;
      }

      // 6b. Amendment consistency: a narrative that mentions an amendment with
      //     no structured amendment, or an outOfRule order without its
      //     amendment, is logged and re-run once (framework v3.3 §9).
      llmResult = await this._ensureAmendmentConsistency(llmResult, {
        targetDate, systemPrompt, userMessage, model, maxInputTokens, maxOutputTokens,
      });

      // 7. Build domain entities from the structured result. Telemetry folds in
      //    the IMF classify call's usage (Feature 006, FR-022).
      let analysis;
      let orders;
      try {
        analysis = new WeeklyAnalysis({
          date: targetDate,
          status: 'completed',
          generatedAt: startedAt,
          modelUsed: model,
          promptVersion: INSTRUCTIONS_PROMPT_VERSION,
          summary: llmResult.summary,
          markdownBody: llmResult.markdownBody,
          riesgoPaisBp,
          riesgoPaisAsOf,
          portfolioSnapshot,
          // Feature 013: zero/negative-value administrative positions (excluded
          // from drift/caps; [] when none).
          administrativePositions,
          // Feature 014: cross-broker duplicate-holdings groups ([] when none).
          duplications,
          // Feature 019: earmarked-broker positions ([] when none).
          earmarkedPositions,
          // Feature 020: orders awaiting owner confirmation ([] when none).
          confirmationItems,
          macroContext,
          portfolioTotals,
          positionChanges,
          // Feature 012: deterministic macro week-over-week comparison.
          macroChanges,
          // Feature 021: sustained-trigger durations (null only if never computed).
          sustainedTriggers,
          // Feature 010: code-computed sections (null when targets unavailable).
          driftByBucket,
          driftByAssetClass,
          concentrationCaps,
          // Feature 010: LLM-emitted sections (null when the model omitted them).
          watchlist: llmResult.watchlist || null,
          weekOverWeek: llmResult.weekOverWeek || null,
          amendments: Array.isArray(llmResult.amendments) ? llmResult.amendments : [],
          tokensIn: llmResult.usage.inputTokens + macroUsage.inputTokens,
          tokensOut: llmResult.usage.outputTokens + macroUsage.outputTokens,
          costUsd: Number((llmResult.usage.costUsd + macroUsage.costUsd).toFixed(4)),
          durationMs: this._clock().getTime() - startedAt.getTime(),
          instructionsHistoryRowKey,
          ...frameworkStamp,
        });

        // Feature 020 (FR-003/FR-013): an order whose chain is stale or likely
        // filled is never saved as a normal order; it lives on as a confirmation
        // item. Younger repeats are stamped with their age (FR-002). Surviving
        // orders are re-indexed contiguously.
        const blockedKeys = new Set(pendingChains.filter((c) => c.reason !== 'fresh').map((c) => c.key));
        const ageByKey = new Map(pendingChains.filter((c) => c.reason === 'fresh').map((c) => [c.key, c.ageWeeks]));
        const keptOrders = (llmResult.orders || []).filter((o) => !blockedKeys.has(PendingOrderTracker.keyOf(o)));
        if (keptOrders.length !== (llmResult.orders || []).length) {
          logger.info('GenerateWeeklyAnalysis: dropped re-issued stale/likely-filled orders', {
            date: targetDate,
            dropped: (llmResult.orders || []).length - keptOrders.length,
          });
        }
        orders = keptOrders.map((o, idx) => new SuggestedOrder({
          analysisDate: targetDate,
          index: idx,
          broker: o.broker,
          symbol: o.symbol,
          side: o.side,
          quantity: o.quantity,
          rationale: o.rationale,
          conviction: o.conviction,
          ageWeeks: ageByKey.get(PendingOrderTracker.keyOf(o)) || 0,
          outOfRule: o.outOfRule === true,
          ruleRef: o.ruleRef || null,
        }));
      } catch (buildErr) {
        // The paid LLM call already happened: persist a failed row carrying its
        // usage so the spend is recorded, instead of losing it to a bare throw.
        return await this._persistFailed({
          ...capturedBase,
          llmUsage: llmResult.usage,
          errorMessage: `analysis result rejected after LLM call: ${buildErr && buildErr.name ? buildErr.name : 'Error'}: ${buildErr && buildErr.message ? buildErr.message : String(buildErr)}`,
        });
      }

      // 8. Persist.
      await this._analysisRepository.upsert(analysis, orders);

      // 9. Metadata-only log (no prompt, no response body).
      logger.info('GenerateWeeklyAnalysis: completed', {
        date: targetDate,
        model,
        tokensIn: analysis.tokensIn,
        tokensOut: analysis.tokensOut,
        costUsd: analysis.costUsd,
        orderCount: orders.length,
        durationMs: analysis.durationMs,
        riesgoPaisBp: analysis.riesgoPaisBp,
        instructionsHistoryRowKey,
      });

      return analysis;
    } catch (err) {
      logger.error('GenerateWeeklyAnalysis: unhandled failure', {
        date: targetDate,
        errorType: err && err.name ? err.name : 'Error',
      });
      throw err;
    }
  }

  // ==================== Helpers ====================

  async _persistFailed({
    targetDate, startedAt, model, portfolioSnapshot, errorMessage,
    instructionsHistoryRowKey = null,
    frameworkStamp = null,
    administrativePositions = [],
    earmarkedPositions = [],
    duplications = null,
    macroContext = null, macroUsage = null, llmUsage = null, portfolioTotals = null,
    positionChanges = null, macroChanges = null, sustainedTriggers = null, riesgoPaisBp = null, riesgoPaisAsOf = null,
  }) {
    // Feature 006: whatever context was gathered before the failure is
    // preserved on the failed row (macro, totals, position changes) and the
    // IMF classify cost — if any — is still recorded (FR-014). The failed
    // submit call's own usage (llmUsage) is folded in so tokensOut/costUsd
    // reflect what the run actually spent.
    const macro = macroUsage || { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const llm = llmUsage || { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const usage = {
      inputTokens: (macro.inputTokens || 0) + (llm.inputTokens || 0),
      outputTokens: (macro.outputTokens || 0) + (llm.outputTokens || 0),
      costUsd: Number(((macro.costUsd || 0) + (llm.costUsd || 0)).toFixed(4)),
    };
    const failed = new WeeklyAnalysis({
      date: targetDate,
      status: 'failed',
      generatedAt: startedAt,
      modelUsed: model,
      promptVersion: INSTRUCTIONS_PROMPT_VERSION,
      portfolioSnapshot,
      administrativePositions,
      earmarkedPositions,
      duplications,
      macroContext,
      portfolioTotals,
      positionChanges,
      macroChanges,
      sustainedTriggers,
      riesgoPaisBp,
      riesgoPaisAsOf,
      tokensIn: usage.inputTokens || 0,
      tokensOut: usage.outputTokens || 0,
      costUsd: usage.costUsd || 0,
      durationMs: this._clock().getTime() - startedAt.getTime(),
      errorMessage,
      instructionsHistoryRowKey,
      ...(frameworkStamp || {}),
    });
    await this._analysisRepository.upsert(failed, []);
    logger.warn('GenerateWeeklyAnalysis: failed', {
      date: targetDate,
      model,
      errorMessage,
      durationMs: failed.durationMs,
    });
    return failed;
  }

  async _loadPreviousAnalysis(currentDate) {
    try {
      const recent = await this._analysisRepository.getLatest(5);
      const candidate = recent.find((a) => a.date < currentDate);
      if (!candidate) return null;
      const withOrders = await this._analysisRepository.getByDate(candidate.date);
      if (!withOrders) return null;
      return {
        date: withOrders.analysis.date,
        status: withOrders.analysis.status,
        summary: withOrders.analysis.summary,
        markdownBody: withOrders.analysis.markdownBody,
        portfolioSnapshot: withOrders.analysis.portfolioSnapshot,
        // Feature 006: prior macro panel for trend reasoning (FR-010) and the
        // prior IMF reading for carry-forward (FR-007). Null on pre-feature rows.
        macroContext: withOrders.analysis.macroContext || null,
        orders: withOrders.orders.map((o) => ({
          broker: o.broker,
          symbol: o.symbol,
          side: o.side,
          quantity: o.quantity,
          rationale: o.rationale,
          conviction: o.conviction,
          // Feature 007: tell the model what was actually done with each prior
          // suggestion (pending = not yet recorded) so it stops inferring (FR-009).
          executionStatus: o.executionStatus || 'pending',
        })),
      };
    } catch (err) {
      logger.warn('Could not load previous analysis; treating as first run', { errorType: err && err.name });
      return null;
    }
  }

  /**
   * Feature 020: the last completed analyses before `currentDate` with their
   * orders, position changes and confirmation items, for PendingOrderTracker.
   * Degrades to [] (no prior orders) on any storage error — the run must still
   * work (FR-011); at worst a stale order is re-issued once more.
   */
  async _loadPriorWeeksForOrders(currentDate) {
    try {
      const recent = await this._analysisRepository.getLatest(PendingOrderTracker.MAX_LOOKBACK_WEEKS + 2);
      const dates = (recent || [])
        .filter((a) => a.date < currentDate && a.status === 'completed')
        .slice(0, PendingOrderTracker.MAX_LOOKBACK_WEEKS)
        .map((a) => a.date);
      const weeks = [];
      for (const date of dates) {
        const found = await this._analysisRepository.getByDate(date);
        if (!found || !found.analysis) continue;
        weeks.push({
          date,
          status: found.analysis.status,
          positionChanges: found.analysis.positionChanges,
          confirmationItems: found.analysis.confirmationItems || [],
          orders: (found.orders || []).map((o) => ({
            index: o.index,
            broker: o.broker,
            symbol: o.symbol,
            side: o.side,
            quantity: o.quantity,
            executionStatus: o.executionStatus || 'pending',
          })),
        });
      }
      return weeks;
    } catch (err) {
      logger.warn('Could not load prior orders; treating as no pending orders', { errorType: err && err.name });
      return [];
    }
  }

  /**
   * Check the LLM result with AmendmentConsistencyChecker. On a problem, log a
   * warning and re-run the model once, telling it what was inconsistent. The
   * retry's result is used (its usage is added to the first call's); if the
   * retry itself fails, the first result is kept. A second inconsistency is
   * logged and saved as is — never a third call.
   * @private
   */
  async _ensureAmendmentConsistency(llmResult, { targetDate, systemPrompt, userMessage, model, maxInputTokens, maxOutputTokens }) {
    const first = AmendmentConsistencyChecker.check(llmResult);
    if (first.ok) return llmResult;
    logger.warn('GenerateWeeklyAnalysis: amendment consistency check failed; re-running once', {
      date: targetDate,
      problems: first.problems.map((p) => p.code),
    });
    let retry;
    try {
      retry = await this._llmClient.submitAnalysis({
        systemPrompt,
        userMessage: [
          userMessage,
          '',
          '## consistencyRetry',
          'Your previous submission was inconsistent and has been discarded. Submit the full analysis again, fixing these problems: every amendment the narrative mentions must be in `amendments`, and every order with `outOfRule: true` needs a `ruleRef` and an amendment whose `rule` names it.',
          ...first.problems.map((p) => `- ${p.message}`),
        ].join('\n'),
        toolSchema: this._toolSchema,
        model,
        maxInputTokens,
        maxOutputTokens,
      });
    } catch (err) {
      logger.warn('GenerateWeeklyAnalysis: consistency re-run failed; keeping the first result', {
        date: targetDate,
        errorType: err && err.name,
      });
      return llmResult;
    }
    const second = AmendmentConsistencyChecker.check(retry);
    if (!second.ok) {
      logger.warn('GenerateWeeklyAnalysis: amendment consistency still failing after re-run; saving as is', {
        date: targetDate,
        problems: second.problems.map((p) => p.code),
      });
    }
    const u1 = llmResult.usage || {};
    const u2 = retry.usage || {};
    return {
      ...retry,
      usage: {
        inputTokens: (u1.inputTokens || 0) + (u2.inputTokens || 0),
        outputTokens: (u1.outputTokens || 0) + (u2.outputTokens || 0),
        costUsd: Number(((u1.costUsd || 0) + (u2.costUsd || 0)).toFixed(4)),
      },
    };
  }

  /**
   * Feature 021: prior completed analyses' macro panels, newest first, for the
   * sustained-trigger day counts. One `getLatest` call carries them (rows are
   * already parsed). A failure degrades to "no history" — the run continues.
   * @private
   */
  async _loadPriorMacroHistory(targetDate) {
    try {
      const limit = Math.ceil(SustainedTriggerEvaluator.MAX_REQUIRED_DAYS / 7) + 3;
      const recent = await this._analysisRepository.getLatest(limit);
      return (recent || [])
        .filter((a) => a && a.date < targetDate && a.status === 'completed')
        .map((a) => ({ date: a.date, status: a.status, macroContext: a.macroContext || null }));
    } catch (err) {
      logger.warn('Could not load prior macro history; sustained triggers treated as having no history', { errorType: err && err.name });
      return [];
    }
  }

  _snapshotFromSummary(summary) {
    if (!summary || !Array.isArray(summary.positions)) return [];
    return summary.positions
      .filter((p) => (p.status || 'open') !== 'closed')
      .map((p) => ({
        broker: p.brokerId,
        assetType: p.assetType,
        symbol: p.symbol,
        quantity: Number(p.quantity) || 0,
        averageCost: Number(p.averageCost) || 0,
        currentPrice: p.currentPrice !== undefined && p.currentPrice !== null ? Number(p.currentPrice) : null,
        currency: p.currency,
        valueUsd: Number(p.valueUsd) || 0,
      }));
  }

  _buildUserMessage({ generatedAt, portfolioSummary, previousAnalysis, macroContext, portfolioTotals, positionChanges, administrativePositions = [], earmarkedPositions = [], duplications = null, concentrationCaps = null, upcomingEvents = null, pendingChains = [], sustainedTriggers = null }) {
    const adminPositions = Array.isArray(administrativePositions) ? administrativePositions : [];
    const earmarkedList = Array.isArray(earmarkedPositions) ? earmarkedPositions : [];
    // Feature 019: identify raw summary positions already classified earmarked
    // (by broker+assetType+symbol) so they can be excluded from `holdings` below,
    // the same way administrative positions already are via the valueUsd filter.
    const earmarkedKeys = new Set(earmarkedList.map((p) => `${p.broker}__${p.assetType}__${p.symbol}`));
    // The full per-position holdings list is delivered separately as an
    // authoritative `currentHoldings` block (below), so it is pulled out of the
    // portfolioSummary aggregates to avoid duplicating it in the prompt.
    // Feature 013: only the investable holdings (valueUsd > 0) go in
    // currentHoldings; the zero/negative-value stubs are delivered in a separate
    // `administrativePositions` block (below) so the model does not flag them.
    // Feature 019: earmarked-broker positions are also excluded — they get their
    // own `earmarkedPositions` block instead.
    const holdings = (portfolioSummary && Array.isArray(portfolioSummary.positions))
      ? portfolioSummary.positions.filter((p) => (Number(p.valueUsd) || 0) > 0
          && !earmarkedKeys.has(`${p.brokerId}__${p.assetType}__${p.symbol}`))
      : null;
    const dupGroups = Array.isArray(duplications) ? duplications : [];
    // Feature 011 (FR-002): also strip topPerformers/bottomPerformers from the
    // prompt copy — they are derivable from currentHoldings and pure token
    // overhead. PortfolioCalculator.summary() is unchanged, so the dashboard
    // still receives them (FR-011). To restore them in the prompt, drop
    // `topPerformers`/`bottomPerformers` from this destructured omit-list.
    const summaryForPrompt = portfolioSummary
      ? (() => {
          const { positions: _positions, topPerformers: _topPerformers, bottomPerformers: _bottomPerformers, ...rest } = portfolioSummary;
          return rest;
        })()
      : portfolioSummary;
    // The prior week's full narrative (markdownBody) and snapshot are NOT fed
    // back into the prompt: the narrative is a contamination vector (any
    // instrument the model once mentioned gets carried forward indefinitely,
    // even if never held), and the snapshot is redundant with currentHoldings +
    // positionChanges. Feature 015 (FR-003): the prior macro panel is also
    // dropped here — the deterministic macro week-over-week comparison (feature
    // 012, `## macroChanges`) already expresses the prior→current macro deltas,
    // so re-sending the raw prior panel is redundant. We keep the prior summary
    // and orders (with status) for week-over-week continuity (FR-010).
    const previousForPrompt = previousAnalysis
      ? (() => { const { markdownBody: _markdownBody, portfolioSnapshot: _portfolioSnapshot, macroContext: _priorMacro, ...rest } = previousAnalysis; return rest; })()
      : previousAnalysis;
    const parts = [
      '## generatedAt',
      generatedAt,
      '',
      // Authoritative, complete list of every open position. The model must
      // treat this as ground truth: do NOT reference, hold, or review any
      // instrument that is not in this list (prevents carried-forward
      // hallucinations from the prior narrative).
      '## currentHoldings',
      'These are ALL of the open positions currently held. This is the complete and authoritative holdings list — do not reference, recommend holding, or flag for review any instrument that does not appear here.',
    ];
    // Feature 011 (FR-001): compact JSON (no 2-space indent) throughout — the
    // pretty-print whitespace was pure token overhead the model does not need.
    if (holdings) {
      parts.push('```json', JSON.stringify(holdings), '```');
    } else {
      parts.push('unavailable');
    }
    // Feature 013: zero/negative-value administrative positions, surfaced as a
    // distinct, explicitly-labeled block so the model can reference them but does
    // NOT raise them as holdings to review (FR-010). Omitted when there are none.
    if (adminPositions.length > 0) {
      parts.push(
        '',
        '## administrativePositions',
        'These are excluded zero-value/legacy stubs (computed value <= 0, no recoverable price). They are deliberately excluded from allocation drift and concentration caps. Do NOT flag them for review or suggest orders for them; they are listed only for awareness.',
        '```json',
        JSON.stringify(adminPositions),
        '```'
      );
    }
    // Feature 019: earmarked reserve capital held at an owner-designated
    // broker, excluded from invested-capital reasoning and reported as its own
    // separate total (FR-003, FR-004, FR-008). Omitted when there are none.
    if (earmarkedList.length > 0) {
      const earmarkedTotalUsd = Number(
        earmarkedList.reduce((sum, p) => sum + (Number(p.valueUsd) || 0), 0).toFixed(2)
      );
      parts.push(
        '',
        '## earmarkedPositions',
        'These positions are earmarked reserve capital, set aside for a purpose outside ordinary portfolio management. Exclude them entirely from "invested capital" reasoning and every allocation/target percentage; report their combined total as its own separate line in your narrative; do NOT suggest deploying, trimming, or selling them.',
        '```json',
        JSON.stringify({ positions: earmarkedList, totalUsd: earmarkedTotalUsd }),
        '```'
      );
    }
    // Feature 014: cross-broker duplicate-holdings groups, detected
    // deterministically and rendered as their own table. Labeled so the model
    // references them but does NOT re-enumerate them item-by-item (FR-012).
    // Omitted when there are none.
    if (dupGroups.length > 0) {
      parts.push(
        '',
        '## duplications',
        'These cross-broker duplicate holdings (the same underlying held in 2+ broker/wrapper placements) were detected deterministically and are shown to the owner as a separate table. Reference them if relevant, but do NOT re-list each placement — the table already enumerates them.',
        '```json',
        JSON.stringify(dupGroups),
        '```'
      );
    }
    // Feature 010 follow-up: the code-computed concentration-cap status was
    // persisted for the dashboard but never delivered to the model, forcing it
    // to re-derive cap percentages from raw holdings (and making escalation
    // rules in the instructions document unenforceable). Delivered compact,
    // exact figures; omitted when targets are unavailable (null/[]).
    if (Array.isArray(concentrationCaps) && concentrationCaps.length > 0) {
      parts.push(
        '',
        '## concentrationCaps',
        'Code-computed concentration status per capped instrument/group (percent of investable holdings vs soft/hard limits). Use these exact figures for cap and escalation reasoning; do not recompute them from holdings.',
        '```json',
        JSON.stringify(concentrationCaps),
        '```'
      );
    }
    // Feature 017 (FR-005): cash-relevant events inside the next 28 days
    // (maturities, declared dividends). Omitted entirely when there are none —
    // an empty section is pure token overhead (011/015 lineage).
    if (Array.isArray(upcomingEvents) && upcomingEvents.length > 0) {
      parts.push(
        '',
        '## upcomingEvents',
        'Maturities and declared dividends within the next 28 days (amounts are USD estimates; null = not estimable). Anticipate this incoming cash in your suggestions — e.g. plan reinvestment of a maturity before it lands — instead of discovering it next week.',
        '```json',
        JSON.stringify(upcomingEvents),
        '```'
      );
    }
    parts.push(
      '',
      '## portfolioSummary',
      '```json',
      JSON.stringify(summaryForPrompt),
      '```',
      '',
      // Feature 011 (FR-002): the former `## portfolioTotals` block duplicated
      // portfolioSummary (totals by currency, grand total, unrealized P&L, cost
      // basis); the only unique datum is the MEP rate, kept as a one-liner.
      // portfolioTotals is still computed + persisted on the WeeklyAnalysis and
      // shown on the dashboard (FR-011) — only this prompt block is removed.
      '## mepRate',
      portfolioTotals && portfolioTotals.mepRate != null
        ? `${portfolioTotals.mepRate}${portfolioTotals.mepRateAsOf ? ` (as of ${portfolioTotals.mepRateAsOf})` : ''}`
        : 'unavailable',
      '',
      // Feature 006: precomputed week-over-week position changes. null = unknown
      // (no prior snapshot); [] = no changes; otherwise the exact deltas.
      '## positionChanges'
    );
    if (positionChanges === null) {
      parts.push('unknown — no prior snapshot to compare');
    } else if (positionChanges.length === 0) {
      parts.push('none — no positions changed this week');
    } else {
      parts.push('```json', JSON.stringify(positionChanges), '```');
    }
    // The previousAnalysis block carries the prior macro panel (when present),
    // so the model can reason about week-over-week direction (FR-010).
    parts.push('', '## previousAnalysis');
    if (previousForPrompt) {
      parts.push('```json', JSON.stringify(previousForPrompt), '```');
    } else {
      parts.push('none — first run');
    }
    // Feature 020: orders still pending from earlier weeks. `reason` stale /
    // likely-filled means the system will NOT save a repeat as a normal order;
    // it is shown to the owner as a confirmation item instead.
    parts.push('', '## pendingOrders');
    if (pendingChains.length === 0) {
      parts.push('none');
    } else {
      parts.push('```json', JSON.stringify({
        maxConsecutiveIssues: PendingOrderTracker.MAX_CONSECUTIVE_ISSUES,
        orders: pendingChains.map((c) => ({
          broker: c.broker,
          symbol: c.symbol,
          side: c.side,
          quantity: c.lastQuantity,
          ageWeeks: c.ageWeeks,
          status: 'pending',
          reason: c.reason,
          proposedStatus: c.proposedStatus,
        })),
      }), '```');
    }
    parts.push('', '## macroContext');
    if (macroContext) {
      // Feature 015 (FR-004): omit indicators flagged unavailable instead of
      // sending `{value:null, available:false}` placeholders — they carry no
      // signal and only cost tokens. When all are available this is a no-op.
      const availableMacro = Object.fromEntries(
        Object.entries(macroContext).filter(([, v]) => !(v && typeof v === 'object' && v.available === false))
      );
      parts.push('```json', JSON.stringify(availableMacro), '```');
    } else {
      parts.push('unavailable');
    }
    // Feature 021: code-computed durations of the framework's "sustained Nd"
    // triggers, right after the readings they qualify. Omitted when there is no
    // macro panel (nothing to qualify).
    if (macroContext && Array.isArray(sustainedTriggers) && sustainedTriggers.length > 0) {
      parts.push(
        '',
        '## sustainedTriggers',
        'Code-computed duration of each "sustained" framework trigger, ending at the current reading (the BCRA row is a code-computed 30-day change on gross reserves instead). Report a trigger FIRED only when `durationMet` is true. `direction30d` on riesgoPais selects the widening or tightening branch of the > 800 bp rule. Do not estimate duration yourself. If `includesUnknown` is true, say part of the span rests on weeks with unavailable data; if `historyLimited` is true, say the count is a lower bound.',
        '```json',
        JSON.stringify(sustainedTriggers.map((t) => {
          const row = {
            key: t.key,
            current: t.currentValue,
            asOf: t.currentAsOf,
            condition: t.key === 'bcraReserves'
              ? `gross reserves change over ${t.requiredDays}d ${t.comparator} ${t.threshold} ${t.unit}`
              : `${t.comparator} ${t.threshold} ${t.unit} for ${t.requiredDays}d`,
            status: t.status,
            heldDays: t.heldDays,
          };
          if (t.daysRemaining !== null && t.daysRemaining !== undefined) row.daysRemaining = t.daysRemaining;
          row.durationMet = t.durationMet;
          row.includesUnknown = t.includesUnknown;
          row.historyLimited = t.historyLimited;
          if (t.referenceValue !== null && t.referenceValue !== undefined) {
            row.reading30dEarlier = { value: t.referenceValue, asOf: t.referenceAsOf };
            row.change30d = t.changeValue;
            // Framework v3.3 §5: the EMBI+ > 800 trigger branches on this.
            if (t.key === 'riesgoPais') row.direction30d = t.changeValue > 0 ? 'widening' : 'tightening';
          }
          if (t.note) row.note = t.note;
          return row;
        })),
        '```'
      );
    }
    return parts.join('\n');
  }

  /**
   * Map the portfolio summary's aggregates onto the persisted PortfolioTotals
   * shape (Feature 006, FR-012). Captured once per run, never recomputed.
   * @private
   */
  _totalsFromSummary(summary) {
    if (!summary) return null;
    const byCur = summary.totalByCurrency || {};
    const pnl = summary.unrealizedPnlByCurrency || {};
    const cost = summary.costBasisByCurrency || {};
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    return {
      totalUsd: num(byCur.USD),
      totalArs: num(byCur.ARS),
      grandTotalUsd: num(summary.grandTotalUsd),
      unrealizedPnlUsd: num(pnl.USD),
      unrealizedPnlArs: num(pnl.ARS),
      costBasisUsd: num(cost.USD),
      costBasisArs: num(cost.ARS),
      // Slice D: on a degraded-FX summary mepRate is null and MUST stay null
      // (num() would coerce it to a plausible-looking 0).
      mepRate: Number.isFinite(Number(summary.mepRate)) && summary.mepRate !== null ? Number(summary.mepRate) : null,
      mepRateAsOf: summary.mepRateAsOf || null,
    };
  }

  async _getSetting(key, defaultValue) {
    // AzureSettingsRepository.get returns the raw value string (or null) —
    // no { value } wrapper at the repository boundary.
    try {
      const value = await this._settingsRepository.get(key);
      if (value !== null && value !== undefined && value !== '') return value;
    } catch (_) { /* fallthrough to default */ }
    return defaultValue;
  }

  async _getSettingNumber(key, defaultValue) {
    const raw = await this._getSetting(key, String(defaultValue));
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : defaultValue;
  }

  _toIsoDate(date) {
    return date.toISOString().slice(0, 10);
  }
}

module.exports = GenerateWeeklyAnalysis;
