/**
 * Use Cases Barrel
 *
 * Centralized exports for all application use cases.
 */

const UseCase = require('./UseCase');

// Broker use cases
const { ListBrokers, CreateBroker } = require('./brokers');

// Position use cases
const { ListPositions, AddPosition, UpdatePosition, DeletePosition, GuardedUpdatePosition } = require('./positions');

// Portfolio use cases
const { GetPortfolioSummary } = require('./portfolio');

// Settings use cases
const { GetSetting, UpdateSetting } = require('./settings');

// Price use cases
const { RefreshPrices } = require('./prices');

// Analysis use cases
const GenerateWeeklyAnalysis = require('./analysis/GenerateWeeklyAnalysis');
const RerunWeeklyAnalysis = require('./analysis/RerunWeeklyAnalysis');
const GetCalendarEvents = require('./calendar/GetCalendarEvents');
const SetOrderExecutionStatus = require('./analysis/SetOrderExecutionStatus');
const GetSuggestionScorecard = require('./analysis/GetSuggestionScorecard');
const GetMacroSeries = require('./analysis/GetMacroSeries');
const GetPerformanceSeries = require('./analysis/GetPerformanceSeries');

// Audit use cases (feature 018)
const { ListAuditEntries } = require('./audit');

// Instructions use cases (feature 005)
const {
  GetActiveInstructions,
  SaveInstructions,
  ListInstructionsHistory,
  GetInstructionsHistoryEntry,
  RestoreInstructionsVersion,
  SaveFramework,
  GetFramework,
  DiffFrameworkVersions,
} = require('./instructions');

module.exports = {
  UseCase,
  ListBrokers,
  CreateBroker,
  ListPositions,
  AddPosition,
  UpdatePosition,
  DeletePosition,
  GuardedUpdatePosition,
  GetPortfolioSummary,
  GetSetting,
  UpdateSetting,
  RefreshPrices,
  GenerateWeeklyAnalysis,
  RerunWeeklyAnalysis,
  GetCalendarEvents,
  SetOrderExecutionStatus,
  GetSuggestionScorecard,
  GetMacroSeries,
  GetPerformanceSeries,
  GetActiveInstructions,
  SaveInstructions,
  ListInstructionsHistory,
  GetInstructionsHistoryEntry,
  RestoreInstructionsVersion,
  SaveFramework,
  GetFramework,
  DiffFrameworkVersions,
  ListAuditEntries
};
