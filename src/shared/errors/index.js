/**
 * Centralized export for all error classes
 */

const AppError = require('./AppError');
const DomainError = require('./DomainError');
const ValidationError = require('./ValidationError');
const InfrastructureError = require('./InfrastructureError');
const NotFoundError = require('./NotFoundError');
const ConflictError = require('./ConflictError');

module.exports = {
  AppError,
  DomainError,
  ValidationError,
  InfrastructureError,
  NotFoundError,
  ConflictError
};
