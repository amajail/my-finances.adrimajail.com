/**
 * GenerateWeeklyAnalysis — structured amendments and the consistency re-run.
 *
 * - amendments and outOfRule/ruleRef are carried from the LLM result onto the
 *   saved analysis and orders
 * - a narrative that mentions an amendment with an empty `amendments`, or an
 *   outOfRule order without its amendment, logs a warning and re-runs once
 * - the re-run's result is saved and both calls' usage is added up
 * - a second inconsistency is saved as is (no third call); a failed re-run
 *   keeps the first result
 */

jest.mock('../../../../../src/shared/logging', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
const logger = require('../../../../../src/shared/logging');
const GenerateWeeklyAnalysis = require('../../../../../src/application/use-cases/analysis/GenerateWeeklyAnalysis');

const BODY_OK = 'A long-enough markdown narrative. '.repeat(20);
const BODY_DANGLING = `${BODY_OK}\n\nRouting cash to the fallback vehicle; see the framework amendment below.`;
const AMENDMENT = {
  rule: '§6 T-bill vehicle order',
  change: 'Allow the IOL fallback while IB01 is unpriced.',
  rationale: 'IB01 is an administrative stub.',
  evidence: 'IB01 has no price in this run.',
};
const ORDER = {
  broker: 'iol', symbol: 'SYMBOL', side: 'buy', quantity: 10,
  rationale: 'Deploy idle USD cash into short T-bills under the fallback.', conviction: 'medium',
};

const result = (overrides = {}, usage = { inputTokens: 1000, outputTokens: 200, costUsd: 0.05 }) => ({
  summary: 'Executive summary of the week, covering buckets and conviction.',
  markdownBody: BODY_OK,
  orders: [],
  amendments: [],
  usage,
  ...overrides,
});

function build(...llmResults) {
  const repository = {
    getLatest: jest.fn().mockResolvedValue([]),
    getByDate: jest.fn().mockResolvedValue(null),
    upsert: jest.fn().mockResolvedValue(undefined),
    hasMarkedOrders: jest.fn().mockResolvedValue(false),
  };
  const submitAnalysis = jest.fn();
  llmResults.forEach((r) => (r instanceof Error ? submitAnalysis.mockRejectedValueOnce(r) : submitAnalysis.mockResolvedValueOnce(r)));
  const useCase = new GenerateWeeklyAnalysis({
    analysisRepository: repository,
    llmClient: { submitAnalysis },
    macroContextProvider: {
      getLatest: jest.fn().mockResolvedValue({
        readings: { riesgoPais: { value: 700, asOf: '2026-12-11', available: true } },
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      }),
    },
    getPortfolioSummary: { execute: jest.fn().mockResolvedValue({ totals: { totalUsd: 100000, totalArs: 0 }, positions: [] }) },
    settingsRepository: { get: jest.fn(async (k) => (k === 'analysis.model' ? 'claude-opus-4-7' : null)) },
    instructionsRepository: { getActive: jest.fn().mockResolvedValue({ content: '# instructions', historyRowKey: 'r1', updatedAt: 't' }) },
    clock: () => new Date('2026-12-12T21:00:00Z'),
  });
  return { useCase, repository, submitAnalysis };
}

beforeEach(() => jest.clearAllMocks());

describe('GenerateWeeklyAnalysis — structured amendments', () => {
  it('saves amendments and outOfRule/ruleRef from a consistent result with a single call', async () => {
    const { useCase, repository, submitAnalysis } = build(result({
      orders: [{ ...ORDER, outOfRule: true, ruleRef: '§6 T-bill vehicle order' }],
      amendments: [AMENDMENT],
    }));

    await useCase.execute({ targetDate: '2026-12-12' });

    expect(submitAnalysis).toHaveBeenCalledTimes(1);
    const [analysis, orders] = repository.upsert.mock.calls[0];
    expect(analysis.amendments).toEqual([AMENDMENT]);
    expect(orders[0].outOfRule).toBe(true);
    expect(orders[0].ruleRef).toBe('§6 T-bill vehicle order');
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('amendment consistency'), expect.anything());
  });

  it('saves amendments: [] when the run returned none', async () => {
    const { useCase, repository } = build(result());
    await useCase.execute({ targetDate: '2026-12-12' });
    expect(repository.upsert.mock.calls[0][0].amendments).toEqual([]);
  });

  it('re-runs once when the body mentions an amendment but amendments is empty, and saves the re-run', async () => {
    const { useCase, repository, submitAnalysis } = build(
      result({ markdownBody: BODY_DANGLING }),
      result({ markdownBody: BODY_DANGLING, amendments: [AMENDMENT] }, { inputTokens: 1100, outputTokens: 250, costUsd: 0.06 }),
    );

    await useCase.execute({ targetDate: '2026-12-12' });

    expect(submitAnalysis).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('amendment consistency check failed'),
      expect.objectContaining({ problems: ['body-mentions-amendment'] }),
    );
    const retryMessage = submitAnalysis.mock.calls[1][0].userMessage;
    expect(retryMessage).toContain('## consistencyRetry');
    expect(retryMessage).toContain('see the framework amendment below');
    const [analysis] = repository.upsert.mock.calls[0];
    expect(analysis.amendments).toEqual([AMENDMENT]);
    expect(analysis.costUsd).toBeCloseTo(0.11, 4);
    expect(analysis.tokensOut).toBe(450);
  });

  it('re-runs once when an outOfRule order has no matching amendment', async () => {
    const { useCase, submitAnalysis } = build(
      result({ orders: [{ ...ORDER, outOfRule: true, ruleRef: '§6 T-bill vehicle order' }] }),
      result({ orders: [{ ...ORDER, outOfRule: true, ruleRef: '§6 T-bill vehicle order' }], amendments: [AMENDMENT] }),
    );
    await useCase.execute({ targetDate: '2026-12-12' });
    expect(submitAnalysis).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ problems: ['out-of-rule-without-amendment'] }),
    );
  });

  it('never makes a third call: a still-inconsistent re-run is logged and saved', async () => {
    const { useCase, repository, submitAnalysis } = build(
      result({ markdownBody: BODY_DANGLING }),
      result({ markdownBody: BODY_DANGLING }),
    );
    await useCase.execute({ targetDate: '2026-12-12' });
    expect(submitAnalysis).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('still failing after re-run'), expect.any(Object));
    expect(repository.upsert.mock.calls[0][0].status).toBe('completed');
  });

  it('keeps the first result when the re-run call fails', async () => {
    const { useCase, repository, submitAnalysis } = build(
      result({ markdownBody: BODY_DANGLING }),
      new Error('network'),
    );
    await useCase.execute({ targetDate: '2026-12-12' });
    expect(submitAnalysis).toHaveBeenCalledTimes(2);
    const [analysis] = repository.upsert.mock.calls[0];
    expect(analysis.status).toBe('completed');
    expect(analysis.markdownBody).toBe(BODY_DANGLING);
  });
});
