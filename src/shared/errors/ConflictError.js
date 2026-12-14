const AppError = require('./AppError');

/**
 * Conflict error: the request is well-formed but the resource cannot be
 * changed this way (e.g. a row that only one validated write path may own).
 */
class ConflictError extends AppError {
  /**
   * @param {string} message - What was refused and which path to use instead
   * @param {Object} metadata - Additional context
   */
  constructor(message, metadata = {}) {
    super(message, 409, true, metadata); // 409 Conflict
  }
}

module.exports = ConflictError;
