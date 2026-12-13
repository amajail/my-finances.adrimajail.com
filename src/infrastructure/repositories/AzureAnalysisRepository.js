/**
 * Azure Analysis Repository
 *
 * Implementation of IAnalysisRepository using Azure Table Storage.
 * Owns the `portfolioAnalysis` and `portfolioOrders` tables.
 *
 * Re-run semantics (feature 002, FR-021): a re-run for an existing target
 * date overwrites the analysis row and REPLACES the orders for that date
 * (prior order rows are deleted first). There is no merge — per Clarification
 * Q1, no per-order state survives between runs.
 *
 * Feature: 002-weekly-rebalance-analysis.
 */

const WeeklyAnalysis = require('../../domain/entities/WeeklyAnalysis');
const SuggestedOrder = require('../../domain/entities/SuggestedOrder');
const logger = require('../../shared/logging');
const { NotFoundError } = require('../../shared/errors');
const AzureTableRepository = require('./AzureTableRepository');

/**
 * @implements {IAnalysisRepository}
 */
class AzureAnalysisRepository extends AzureTableRepository {
  /**
   * @param {AzureTableDatabase} [database=null] - Database instance; lazy-created when null.
   */
  constructor(database = null) {
    super(database, { alwaysInitializeProvidedDatabase: true });
  }

  /**
   * @param {number} [limit=20]
   * @returns {Promise<WeeklyAnalysis[]>}
   */
  async getLatest(limit = 20) {
    await this._ensureInitialized();

    const safeLimit = Math.max(1, Math.min(200, parseInt(limit, 10) || 20));
    // Single-partition design: PartitionKey is always 'weekly'. Pull all and
    // sort newest first; row count per year is tiny (~52), so we don't
    // bother with server-side ranges.
    const rows = await this._collect(
      this._database.analysisClient.listEntities({
        queryOptions: { filter: "PartitionKey eq 'weekly'" },
      }),
      (entity) => this._analysisFromEntity(entity),
      'Failed to list weekly analyses'
    );
    rows.sort((a, b) => b.date.localeCompare(a.date));
    return rows.slice(0, safeLimit);
  }

  /**
   * @param {string} date - ISO YYYY-MM-DD
   * @returns {Promise<{ analysis: WeeklyAnalysis, orders: SuggestedOrder[] }|null>}
   */
  async getByDate(date) {
    await this._ensureInitialized();

    const analysisEntity = await this._withNotFound(
      () => this._database.analysisClient.getEntity('weekly', date),
      null,
      `Failed to fetch analysis for ${date}`
    );
    if (analysisEntity === null) {
      return null;
    }

    const orders = await this._collect(
      this._database.ordersClient.listEntities({
        queryOptions: { filter: `PartitionKey eq '${date}'` },
      }),
      (entity) => this._orderFromEntity(entity),
      `Failed to fetch orders for ${date}`
    );
    orders.sort((a, b) => a.index - b.index);

    return {
      analysis: this._analysisFromEntity(analysisEntity),
      orders,
    };
  }

  /**
   * @param {WeeklyAnalysis} weeklyAnalysis
   * @param {SuggestedOrder[]} suggestedOrders
   * @returns {Promise<void>}
   */
  async upsert(weeklyAnalysis, suggestedOrders) {
    await this._ensureInitialized();

    // 1. Delete prior orders for this date (replace semantics, FR-021).
    await this._run(async () => {
      const priorRowKeys = [];
      for await (const entity of this._database.ordersClient.listEntities({
        queryOptions: { filter: `PartitionKey eq '${weeklyAnalysis.date}'` },
      })) {
        priorRowKeys.push(entity.rowKey);
      }
      for (const rowKey of priorRowKeys) {
        try {
          await this._database.ordersClient.deleteEntity(weeklyAnalysis.date, rowKey);
        } catch (delErr) {
          if (delErr.statusCode !== 404) throw delErr;
        }
      }
    }, `Failed to clear prior orders for ${weeklyAnalysis.date}`);

    // 2. Upsert the analysis row.
    await this._run(
      () => this._database.analysisClient.upsertEntity(
        this._analysisToEntity(weeklyAnalysis),
        'Replace'
      ),
      `Failed to upsert analysis for ${weeklyAnalysis.date}`
    );

    // 3. Write the new orders.
    for (const order of suggestedOrders) {
      await this._run(
        () => this._database.ordersClient.upsertEntity(
          this._orderToEntity(order),
          'Replace'
        ),
        `Failed to upsert order ${order.index} for ${weeklyAnalysis.date}`
      );
    }

    logger.debug(`Persisted weekly analysis ${weeklyAnalysis.date} with ${suggestedOrders.length} orders`);
  }

  /**
   * Feature 007: Merge-patch the execution status columns on one order row.
   * Feature 018: optionally records an execution price (Merge preserves a
   * previously stored price when the new patch omits it), and returns the
   * pre-change values under `previous` so callers can audit old→new.
   * @param {string} date
   * @param {number} index
   * @param {{ status: string, note?: string|null, updatedAt: string, executionPrice?: number|null }} patch
   */
  async setOrderExecutionStatus(date, index, { status, note, updatedAt, executionPrice }) {
    await this._ensureInitialized();
    const id = SuggestedOrder.id(date, index);

    // Confirm the order exists (404 → NotFoundError).
    let existing;
    try {
      existing = await this._database.ordersClient.getEntity(id.partitionKey, id.rowKey);
    } catch (error) {
      if (error.statusCode === 404) {
        throw new NotFoundError(`No suggested order ${index} for analysis ${date}`);
      }
      throw error;
    }

    // Merge: only the status columns change; immutable order fields untouched.
    // Empty-string clears the note (Merge leaves omitted properties unchanged).
    const patch = {
      partitionKey: id.partitionKey,
      rowKey: id.rowKey,
      executionStatus: status,
      executionNote: note ? String(note) : '',
      executionUpdatedAt: updatedAt,
    };
    if (executionPrice != null) {
      patch.executionPrice = executionPrice;
    }
    await this._database.ordersClient.updateEntity(patch, 'Merge');

    const previousPrice = typeof existing.executionPrice === 'number' ? existing.executionPrice : null;
    return {
      date,
      index,
      executionStatus: status,
      executionNote: note ? String(note) : null,
      executionUpdatedAt: updatedAt,
      executionPrice: executionPrice != null ? executionPrice : previousPrice,
      previous: {
        executionStatus: existing.executionStatus || 'pending',
        executionNote: existing.executionNote || null,
        executionPrice: previousPrice,
      },
    };
  }

  /**
   * Feature 007: true if any order for the date is non-pending (week frozen).
   * @param {string} date
   * @returns {Promise<boolean>}
   */
  async hasMarkedOrders(date) {
    await this._ensureInitialized();
    for await (const entity of this._database.ordersClient.listEntities({
      queryOptions: { filter: `PartitionKey eq '${date}'` },
    })) {
      if (entity.executionStatus && entity.executionStatus !== 'pending') {
        return true;
      }
    }
    return false;
  }

  /**
   * Feature 007: all orders across every analysis (for the scorecard). The
   * orders table is tiny (a handful per week), so a full scan is fine.
   * @returns {Promise<SuggestedOrder[]>}
   */
  async listAllOrders() {
    await this._ensureInitialized();
    const orders = [];
    for await (const entity of this._database.ordersClient.listEntities()) {
      orders.push(this._orderFromEntity(entity));
    }
    return orders;
  }

  // ==================== Mappers ====================

  _analysisToEntity(wa) {
    const id = WeeklyAnalysis.id(wa.date);
    const entity = {
      partitionKey: id.partitionKey,
      rowKey: id.rowKey,
      status: wa.status,
      generatedAt: wa.generatedAt instanceof Date ? wa.generatedAt.toISOString() : wa.generatedAt,
      modelUsed: wa.modelUsed,
      promptVersion: wa.promptVersion,
      summary: wa.summary || '',
      markdownBody: wa.markdownBody || '',
      riesgoPaisBp: wa.riesgoPaisBp,
      riesgoPaisAsOf: wa.riesgoPaisAsOf || '',
      portfolioSnapshotJson: JSON.stringify(wa.portfolioSnapshot || []),
      tokensIn: wa.tokensIn,
      tokensOut: wa.tokensOut,
      costUsd: wa.costUsd,
      durationMs: wa.durationMs,
      errorMessage: wa.errorMessage || '',
    };
    // Feature 005 (FR-012): only include the property when non-null. Older
    // rows simply lack it; Azure Tables tolerates the missing property on read.
    if (wa.instructionsHistoryRowKey) {
      entity.instructionsHistoryRowKey = wa.instructionsHistoryRowKey;
    }
    // Feature 004 (legacy): preserve the framework reference for pre-005 rows.
    if (wa.frameworkHistoryRowKey) {
      entity.frameworkHistoryRowKey = wa.frameworkHistoryRowKey;
    }
    // Framework version stamp (single-source framework). Only when present.
    if (wa.frameworkVersion) entity.frameworkVersion = wa.frameworkVersion;
    if (wa.frameworkSha256) entity.frameworkSha256 = wa.frameworkSha256;
    if (wa.targetsFrameworkSha256) entity.targetsFrameworkSha256 = wa.targetsFrameworkSha256;
    // Feature 006: macro panel + portfolio totals + position changes, each as a
    // JSON column. Only written when present (pre-feature rows stay clean).
    if (wa.macroContext) {
      entity.macroContextJson = JSON.stringify(wa.macroContext);
    }
    if (wa.portfolioTotals) {
      entity.portfolioTotalsJson = JSON.stringify(wa.portfolioTotals);
    }
    // positionChanges: serialize the literal `null` (unknown) vs `[]` (no
    // change) so the distinction survives a round-trip. A MISSING column also
    // reads back as null. Only skip when the entity never computed it (null).
    if (wa.positionChanges !== null && wa.positionChanges !== undefined) {
      entity.positionChangesJson = JSON.stringify(wa.positionChanges);
    }
    // Feature 010: six optional structured sections, each as a JSON column.
    // Only written when non-null so pre-feature rows (and absent sections)
    // stay clean. A re-run upserts with 'Replace', so a section present last
    // week but null this week is dropped (FR-013) — the column simply isn't
    // written and reads back as null.
    if (wa.driftByBucket !== null && wa.driftByBucket !== undefined) {
      entity.driftByBucketJson = JSON.stringify(wa.driftByBucket);
    }
    if (wa.driftByAssetClass !== null && wa.driftByAssetClass !== undefined) {
      entity.driftByAssetClassJson = JSON.stringify(wa.driftByAssetClass);
    }
    if (wa.concentrationCaps !== null && wa.concentrationCaps !== undefined) {
      entity.concentrationCapsJson = JSON.stringify(wa.concentrationCaps);
    }
    if (wa.watchlist !== null && wa.watchlist !== undefined) {
      entity.watchlistJson = JSON.stringify(wa.watchlist);
    }
    if (wa.weekOverWeek !== null && wa.weekOverWeek !== undefined) {
      entity.weekOverWeekJson = JSON.stringify(wa.weekOverWeek);
    }
    if (wa.frameworkAmendments !== null && wa.frameworkAmendments !== undefined) {
      entity.frameworkAmendmentsJson = JSON.stringify(wa.frameworkAmendments);
    }
    // Structured FRAMEWORK AMENDMENTS get their own column. [] is written too,
    // so "the run returned none" stays distinguishable from "pre-feature row".
    if (Array.isArray(wa.amendments)) {
      entity.amendmentsJson = JSON.stringify(wa.amendments);
    }
    // Feature 012: deterministic macro week-over-week comparison. Only written
    // when non-null; a re-run upserts with 'Replace', so a comparison present
    // last week but null this week is dropped (FR-012).
    if (wa.macroChanges !== null && wa.macroChanges !== undefined) {
      entity.macroChangesJson = JSON.stringify(wa.macroChanges);
    }
    // Feature 013: administrative / non-investable positions. Only written when
    // non-empty so pre-feature rows and runs with no stubs stay clean; a re-run
    // upserts with 'Replace', so a section present last week but empty this week
    // is dropped (the column simply isn't written and reads back as []).
    if (Array.isArray(wa.administrativePositions) && wa.administrativePositions.length > 0) {
      entity.administrativePositionsJson = JSON.stringify(wa.administrativePositions);
    }
    // Feature 014: cross-broker duplicate-holdings groups. Only written when
    // non-empty; a re-run upserts with 'Replace', so a section present last week
    // but empty this week is dropped (reads back as null).
    if (Array.isArray(wa.duplications) && wa.duplications.length > 0) {
      entity.duplicationsJson = JSON.stringify(wa.duplications);
    }
    // Feature 019: earmarked-broker positions. Only written when non-empty so
    // pre-feature rows and runs with no earmarked positions stay clean; a
    // re-run upserts with 'Replace', so a section present last week but empty
    // this week (broker designation changed/cleared, or the position closed)
    // is dropped (the column simply isn't written and reads back as []).
    if (Array.isArray(wa.earmarkedPositions) && wa.earmarkedPositions.length > 0) {
      entity.earmarkedPositionsJson = JSON.stringify(wa.earmarkedPositions);
    }
    // Feature 020: confirmation items. Only written when non-empty; a re-run
    // upserts with 'Replace', so items resolved since last run are dropped.
    if (Array.isArray(wa.confirmationItems) && wa.confirmationItems.length > 0) {
      entity.confirmationItemsJson = JSON.stringify(wa.confirmationItems);
    }
    // Feature 021: sustained-trigger durations. Only written when computed; a
    // re-run upserts with 'Replace', so the column always reflects the latest run.
    if (Array.isArray(wa.sustainedTriggers)) {
      entity.sustainedTriggersJson = JSON.stringify(wa.sustainedTriggers);
    }
    return entity;
  }

  _analysisFromEntity(entity) {
    let portfolioSnapshot = [];
    if (entity.portfolioSnapshotJson) {
      try {
        portfolioSnapshot = JSON.parse(entity.portfolioSnapshotJson);
      } catch (parseErr) {
        logger.warn(`Could not parse portfolioSnapshotJson for ${entity.rowKey}`, parseErr);
        portfolioSnapshot = [];
      }
    }
    // Feature 006: parse the three JSON columns; absent column → null
    // (pre-feature rows). Malformed JSON → null with a warning.
    const macroContext = this._parseJsonColumn(entity.macroContextJson, entity.rowKey, 'macroContextJson', null);
    const portfolioTotals = this._parseJsonColumn(entity.portfolioTotalsJson, entity.rowKey, 'portfolioTotalsJson', null);
    // positionChanges: a stored literal "null" parses back to null (unknown);
    // "[]" parses to [] (no change); absent column → null.
    const positionChanges = entity.positionChangesJson !== undefined
      ? this._parseJsonColumn(entity.positionChangesJson, entity.rowKey, 'positionChangesJson', null)
      : null;
    // Feature 010: parse the six structured-section columns; absent → null
    // (pre-feature rows / sections not produced). Malformed JSON → null + warn.
    const driftByBucket = this._parseJsonColumn(entity.driftByBucketJson, entity.rowKey, 'driftByBucketJson', null);
    const driftByAssetClass = this._parseJsonColumn(entity.driftByAssetClassJson, entity.rowKey, 'driftByAssetClassJson', null);
    const concentrationCaps = this._parseJsonColumn(entity.concentrationCapsJson, entity.rowKey, 'concentrationCapsJson', null);
    const watchlist = this._parseJsonColumn(entity.watchlistJson, entity.rowKey, 'watchlistJson', null);
    const weekOverWeek = this._parseJsonColumn(entity.weekOverWeekJson, entity.rowKey, 'weekOverWeekJson', null);
    const frameworkAmendments = this._parseJsonColumn(entity.frameworkAmendmentsJson, entity.rowKey, 'frameworkAmendmentsJson', null);
    // Structured amendments (absent on pre-feature rows → null).
    const amendments = this._parseJsonColumn(entity.amendmentsJson, entity.rowKey, 'amendmentsJson', null);
    // Feature 012: macro week-over-week comparison (absent on pre-feature rows → null).
    const macroChanges = this._parseJsonColumn(entity.macroChangesJson, entity.rowKey, 'macroChangesJson', null);
    // Feature 013: administrative positions (absent on pre-feature rows / no stubs → []).
    const administrativePositions = this._parseJsonColumn(entity.administrativePositionsJson, entity.rowKey, 'administrativePositionsJson', []);
    // Feature 014: duplicate-holdings groups (absent on pre-feature rows / none → null).
    const duplications = this._parseJsonColumn(entity.duplicationsJson, entity.rowKey, 'duplicationsJson', null);
    // Feature 019: earmarked-broker positions (absent on pre-feature rows / none → []).
    const earmarkedPositions = this._parseJsonColumn(entity.earmarkedPositionsJson, entity.rowKey, 'earmarkedPositionsJson', []);
    // Feature 020: confirmation items (absent on pre-feature rows / none → []).
    const confirmationItems = this._parseJsonColumn(entity.confirmationItemsJson, entity.rowKey, 'confirmationItemsJson', []);
    // Feature 021: sustained-trigger durations (absent on pre-feature rows → null).
    const sustainedTriggers = this._parseJsonColumn(entity.sustainedTriggersJson, entity.rowKey, 'sustainedTriggersJson', null);
    return new WeeklyAnalysis({
      date: entity.rowKey,
      status: entity.status,
      generatedAt: entity.generatedAt,
      modelUsed: entity.modelUsed,
      promptVersion: entity.promptVersion,
      summary: entity.summary || null,
      markdownBody: entity.markdownBody || null,
      riesgoPaisBp: entity.riesgoPaisBp !== undefined && entity.riesgoPaisBp !== '' ? entity.riesgoPaisBp : null,
      riesgoPaisAsOf: entity.riesgoPaisAsOf || null,
      portfolioSnapshot,
      tokensIn: entity.tokensIn || 0,
      tokensOut: entity.tokensOut || 0,
      costUsd: entity.costUsd || 0,
      durationMs: entity.durationMs || 0,
      errorMessage: entity.errorMessage || null,
      // Feature 005 (FR-012/FR-013): absent on pre-feature rows → null.
      instructionsHistoryRowKey: entity.instructionsHistoryRowKey || null,
      // Feature 004 (legacy): absent on pre-004 and post-005 rows → null.
      frameworkHistoryRowKey: entity.frameworkHistoryRowKey || null,
      frameworkVersion: entity.frameworkVersion || null,
      frameworkSha256: entity.frameworkSha256 || null,
      targetsFrameworkSha256: entity.targetsFrameworkSha256 || null,
      // Feature 006: macro/totals/changes (absent on pre-feature rows → null).
      macroContext,
      portfolioTotals,
      positionChanges,
      // Feature 010: structured sections (absent on pre-feature rows → null).
      driftByBucket,
      driftByAssetClass,
      concentrationCaps,
      watchlist,
      weekOverWeek,
      frameworkAmendments,
      amendments,
      // Feature 012:
      macroChanges,
      // Feature 013:
      administrativePositions,
      // Feature 014:
      duplications,
      // Feature 019:
      earmarkedPositions,
      // Feature 020:
      confirmationItems,
      // Feature 021:
      sustainedTriggers,
    });
  }

  /**
   * Parse a JSON-string column, returning `fallback` when absent and logging a
   * warning (then returning `fallback`) on malformed JSON. (Feature 006.)
   * @private
   */
  _parseJsonColumn(raw, rowKey, columnName, fallback) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    try {
      return JSON.parse(raw);
    } catch (parseErr) {
      logger.warn(`Could not parse ${columnName} for ${rowKey}`, parseErr);
      return fallback;
    }
  }

  _orderToEntity(order) {
    const id = SuggestedOrder.id(order.analysisDate, order.index);
    const entity = {
      partitionKey: id.partitionKey,
      rowKey: id.rowKey,
      indexNum: order.index,
      broker: order.broker,
      symbol: order.symbol,
      side: order.side,
      quantity: order.quantity,
      rationale: order.rationale,
      conviction: order.conviction,
    };
    // Feature 007: execution status columns (only when set, to keep new rows clean).
    if (order.executionStatus && order.executionStatus !== 'pending') {
      entity.executionStatus = order.executionStatus;
    }
    if (order.executionNote) entity.executionNote = order.executionNote;
    if (order.executionUpdatedAt) entity.executionUpdatedAt = order.executionUpdatedAt;
    // Feature 018: optional execution price (only when set, same as above).
    if (order.executionPrice != null) entity.executionPrice = order.executionPrice;
    // Feature 020: carry-over age (only when > 0, to keep new rows clean).
    if (order.ageWeeks > 0) entity.ageWeeks = order.ageWeeks;
    // Out-of-rule flag (only when true, to keep new rows clean).
    if (order.outOfRule) {
      entity.outOfRule = true;
      if (order.ruleRef) entity.ruleRef = order.ruleRef;
    }
    return entity;
  }

  _orderFromEntity(entity) {
    return new SuggestedOrder({
      analysisDate: entity.partitionKey,
      index: entity.indexNum !== undefined ? entity.indexNum : parseInt(entity.rowKey, 10),
      broker: entity.broker,
      symbol: entity.symbol,
      side: entity.side,
      quantity: entity.quantity,
      rationale: entity.rationale,
      conviction: entity.conviction,
      // Feature 007: absent on pre-feature rows → 'pending'/null.
      executionStatus: entity.executionStatus || 'pending',
      executionNote: entity.executionNote || null,
      executionUpdatedAt: entity.executionUpdatedAt || null,
      // Feature 018: absent on pre-feature rows → null.
      executionPrice: typeof entity.executionPrice === 'number' ? entity.executionPrice : null,
      // Feature 020: absent on pre-feature rows → 0.
      ageWeeks: typeof entity.ageWeeks === 'number' ? entity.ageWeeks : 0,
      // Absent on pre-feature rows → false/null.
      outOfRule: entity.outOfRule === true,
      ruleRef: entity.ruleRef || null,
    });
  }
}

module.exports = AzureAnalysisRepository;
