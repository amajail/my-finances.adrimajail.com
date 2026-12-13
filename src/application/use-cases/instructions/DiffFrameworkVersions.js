/**
 * DiffFrameworkVersions Use Case
 *
 * Unified line diff between two saved versions of the framework document.
 * `from` / `to` are history row keys or the literal 'active'. Defaults:
 * to = 'active', from = the history entry saved just before the active one.
 */

const UseCase = require('../UseCase');
const FrameworkDocument = require('../../../domain/services/FrameworkDocument');
const { lineDiff } = require('../../../shared/utils/lineDiff');
const { NotFoundError, ValidationError } = require('../../../shared/errors');

class DiffFrameworkVersions extends UseCase {
  /**
   * @param {Object} deps
   * @param {IInstructionsRepository} deps.instructionsRepository
   */
  constructor({ instructionsRepository }) {
    super();
    this._instructionsRepository = instructionsRepository;
  }

  async _load(ref) {
    if (ref === 'active') {
      const active = await this._instructionsRepository.getActive();
      if (!active) throw new NotFoundError('instructions', 'analysis.instructionsV1');
      return {
        id: active.historyRowKey || 'active',
        version: active.frameworkVersion || FrameworkDocument.parseVersion(active.content),
        content: active.content,
      };
    }
    const entry = await this._instructionsRepository.getHistoryEntry(ref);
    if (!entry) throw new NotFoundError('history entry', ref);
    return {
      id: entry.id,
      version: entry.frameworkVersion || FrameworkDocument.parseVersion(entry.content),
      content: entry.content,
    };
  }

  /**
   * @param {Object} [input]
   * @param {string} [input.from]
   * @param {string} [input.to='active']
   */
  async execute({ from = null, to = 'active' } = {}) {
    const toRef = to || 'active';
    let fromRef = from;
    if (!fromRef) {
      const recent = await this._instructionsRepository.listHistory({ limit: 2 });
      if (recent.length < 2) {
        throw new ValidationError('there is no earlier version to diff against', [
          { field: 'from', message: 'no earlier version' },
        ]);
      }
      fromRef = recent[1].id;
    }
    const [a, b] = await Promise.all([this._load(fromRef), this._load(toRef)]);
    const diff = lineDiff(a.content, b.content);
    return {
      from: { id: a.id, version: a.version },
      to: { id: b.id, version: b.version },
      added: diff.added,
      removed: diff.removed,
      unified: diff.unified,
    };
  }
}

module.exports = DiffFrameworkVersions;
