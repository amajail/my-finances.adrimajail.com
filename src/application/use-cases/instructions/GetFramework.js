/**
 * GetFramework Use Case
 *
 * Returns the active framework document with its version stamp, and whether
 * the allocation-targets row carries the same stamp (inSync). `managed` is
 * false while the active document predates framework-managed saves.
 */

const UseCase = require('../UseCase');
const SaveFramework = require('./SaveFramework');
const FrameworkDocument = require('../../../domain/services/FrameworkDocument');
const { NotFoundError } = require('../../../shared/errors');

class GetFramework extends UseCase {
  /**
   * @param {Object} deps
   * @param {IInstructionsRepository} deps.instructionsRepository
   * @param {ISettingsRepository} deps.settingsRepository
   */
  constructor({ instructionsRepository, settingsRepository }) {
    super();
    this._instructionsRepository = instructionsRepository;
    this._settingsRepository = settingsRepository;
  }

  /**
   * @param {Object} [input]
   * @param {boolean} [input.includeContent=true]
   */
  async execute({ includeContent = true } = {}) {
    const active = await this._instructionsRepository.getActive();
    if (!active) {
      throw new NotFoundError('instructions', 'analysis.instructionsV1');
    }
    const targetsStamp = await SaveFramework.readTargetsStamp(this._settingsRepository);
    const managed = !!active.frameworkSha256;
    const out = {
      managed,
      version: active.frameworkVersion || FrameworkDocument.parseVersion(active.content),
      sha256: active.frameworkSha256 || FrameworkDocument.hash(active.content),
      historyRowKey: active.historyRowKey,
      updatedAt: active.updatedAt,
      hasTargetsBlock: FrameworkDocument.hasTargetsBlock(active.content),
      targets: targetsStamp,
      inSync: managed && !!targetsStamp && targetsStamp.sha256 === active.frameworkSha256,
    };
    if (includeContent) out.content = active.content;
    return out;
  }
}

module.exports = GetFramework;
