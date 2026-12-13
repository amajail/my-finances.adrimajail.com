/**
 * SaveFramework Use Case
 *
 * The single write path for the portfolio framework. One document holds the
 * prose AND the machine-readable allocation targets (a ```json targets block
 * in §2). A save:
 *
 *   1. validates the whole document (FrameworkDocument.validate)
 *   2. derives the targets row from the block and writes it, stamped with the
 *      document's version + sha256
 *   3. appends the instructions history row and points the active
 *      instructions row at it, stamped with the same version + sha256
 *
 * Steps 2 and 3 are separate Table Storage writes. If step 3 fails after
 * step 2, the two rows carry different hashes and GenerateWeeklyAnalysis
 * refuses to run ("framework out of sync") until the save is retried — the
 * retry is never a no-op in that state because no-op detection also checks
 * the targets row's stamp.
 *
 * `dryRun: true` validates and diffs against the active document without
 * writing anything. Content is never logged (constitution §I).
 */

const UseCase = require('../UseCase');
const FrameworkDocument = require('../../../domain/services/FrameworkDocument');
const { lineDiff } = require('../../../shared/utils/lineDiff');
const { ValidationError } = require('../../../shared/errors');
const safeAppendAudit = require('../audit/safeAppendAudit');
const logger = require('../../../shared/logging');

const TARGETS_SETTINGS_KEY = 'analysis.allocationTargetsV1';
const MAX_CHANGE_NOTE = 280;

/**
 * Read the framework stamp from the stored targets row ({ version, sha256 } or null).
 * @param {ISettingsRepository} settingsRepository
 */
async function readTargetsStamp(settingsRepository) {
  try {
    const raw = await settingsRepository.get(TARGETS_SETTINGS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.framework && parsed.framework.sha256 ? parsed.framework : null;
  } catch {
    return null;
  }
}

class SaveFramework extends UseCase {
  /**
   * @param {Object} deps
   * @param {IInstructionsRepository} deps.instructionsRepository
   * @param {ISettingsRepository} deps.settingsRepository
   * @param {IAuditRepository} [deps.auditRepository]
   */
  constructor({ instructionsRepository, settingsRepository, auditRepository = null }) {
    super();
    this._instructionsRepository = instructionsRepository;
    this._settingsRepository = settingsRepository;
    this._auditRepository = auditRepository;
  }

  /**
   * @param {Object} input
   * @param {string} input.content - The whole framework document.
   * @param {string|null} [input.changeNote]
   * @param {boolean} [input.dryRun=false]
   * @param {'edit'|'restore'} [input.source='edit']
   * @param {string|null} [input.restoreOfRowKey]
   * @param {{ source?: string, confirmationUsed?: boolean }} [input._audit]
   */
  async execute({
    content,
    changeNote = null,
    dryRun = false,
    source = 'edit',
    restoreOfRowKey = null,
    _audit = null,
  } = {}) {
    let normalizedNote = null;
    if (changeNote !== null && changeNote !== undefined) {
      const trimmed = String(changeNote).trim();
      if (trimmed.length > MAX_CHANGE_NOTE) {
        throw new ValidationError(`changeNote exceeds ${MAX_CHANGE_NOTE} characters`, [
          { field: 'changeNote', message: `exceeds ${MAX_CHANGE_NOTE} characters` },
        ]);
      }
      normalizedNote = trimmed.length > 0 ? trimmed : null;
    }

    const active = await this._instructionsRepository.getActive();
    const activeVersion = active ? active.frameworkVersion || null : null;

    const result = FrameworkDocument.validate(content, {
      activeVersion,
      allowOlderVersion: source === 'restore',
    });

    // Re-saving the active document unchanged is how a targets row that drifted
    // out of sync is repaired, so it never needs the version bump. It is a
    // no-op only when the document is already stamped with this hash AND the
    // targets row carries the same stamp.
    const sameDocument = !!active
      && FrameworkDocument.normalize(active.content) === FrameworkDocument.normalize(content);
    let noop = false;
    if (sameDocument && active.frameworkSha256 === result.sha256) {
      const targetsStamp = await readTargetsStamp(this._settingsRepository);
      noop = !!targetsStamp && targetsStamp.sha256 === result.sha256;
    }
    const errors = sameDocument ? result.errors.filter((e) => e.field !== 'version') : result.errors;
    const valid = errors.length === 0;

    const diff = lineDiff(active ? active.content : '', typeof content === 'string' ? content : '');

    if (dryRun) {
      return {
        dryRun: true,
        valid,
        errors,
        noop,
        version: result.version,
        activeVersion,
        sha256: result.sha256,
        diff,
      };
    }

    if (!valid) {
      throw new ValidationError(`Framework document is invalid (${errors.length} problem(s))`, errors);
    }

    if (noop) {
      logger.debug('SaveFramework: no-op (document and targets already active)');
      return {
        dryRun: false,
        noop: true,
        historyRowKey: active.historyRowKey,
        timestamp: active.updatedAt,
        version: result.version,
        sha256: result.sha256,
        diff: { added: 0, removed: 0 },
      };
    }

    const stamp = { version: result.version, sha256: result.sha256 };

    // Targets row first (see header for the failure-mode rationale).
    await this._settingsRepository.set(
      TARGETS_SETTINGS_KEY,
      JSON.stringify({ ...result.targets, framework: stamp })
    );

    const entry = await this._instructionsRepository.saveActive({
      content,
      changeNote: normalizedNote,
      source,
      restoreOfRowKey: source === 'restore' ? restoreOfRowKey : null,
      framework: stamp,
    });

    await safeAppendAudit(this._auditRepository, {
      operation: 'save_framework',
      targetType: 'framework',
      targetId: `v${result.version}`,
      changes: [
        { field: 'version', old: activeVersion, new: result.version },
        { field: 'sha256', old: active ? active.frameworkSha256 || null : null, new: result.sha256 },
      ],
      details: { linesAdded: diff.added, linesRemoved: diff.removed, source, historyRowKey: entry.id },
      confirmationUsed: !!(_audit && _audit.confirmationUsed),
      source: (_audit && _audit.source) || 'api',
    });

    logger.info('Framework saved', {
      version: result.version,
      sha256: result.sha256.slice(0, 12),
      historyRowKey: entry.id,
      source,
      bytes: result.bytes,
    });

    return {
      dryRun: false,
      noop: false,
      historyRowKey: entry.id,
      timestamp: entry.timestamp,
      version: result.version,
      previousVersion: activeVersion,
      sha256: result.sha256,
      diff: { added: diff.added, removed: diff.removed },
    };
  }
}

SaveFramework.TARGETS_SETTINGS_KEY = TARGETS_SETTINGS_KEY;
SaveFramework.readTargetsStamp = readTargetsStamp;

module.exports = SaveFramework;
