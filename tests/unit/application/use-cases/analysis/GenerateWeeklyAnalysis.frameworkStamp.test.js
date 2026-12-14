/**
 * GenerateWeeklyAnalysis — single-source framework:
 *   - stamps frameworkVersion / frameworkSha256 / targetsFrameworkSha256
 *   - strips the ```json targets block from the system prompt
 *   - refuses (before the model call) when instructions and targets disagree
 */

const GenerateWeeklyAnalysis = require('../../../../../src/application/use-cases/analysis/GenerateWeeklyAnalysis');
const FD = require('../../../../../src/domain/services/FrameworkDocument');
const { doc, targets } = require('../../../../fixtures/frameworkDocument');

const CONTENT = doc();
const SHA = FD.hash(CONTENT);

function build({ instructionsStamp = { frameworkVersion: '3.3.1', frameworkSha256: SHA }, targetsDoc, requireManagedFramework = true } = {}) {
  const repository = {
    getLatest: jest.fn().mockResolvedValue([]),
    getByDate: jest.fn().mockResolvedValue(null),
    upsert: jest.fn().mockResolvedValue(undefined),
    hasMarkedOrders: jest.fn().mockResolvedValue(false),
  };
  const llmClient = {
    submitAnalysis: jest.fn().mockResolvedValue({
      summary: 'A short weekly summary for the test run.',
      markdownBody: 'Narrative. '.repeat(30),
      orders: [],
      usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.05 },
    }),
  };
  const useCase = new GenerateWeeklyAnalysis({
    analysisRepository: repository,
    llmClient,
    macroContextProvider: {
      getLatest: jest.fn().mockResolvedValue({ readings: {}, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }),
    },
    getPortfolioSummary: { execute: jest.fn().mockResolvedValue({ totals: { totalUsd: 100000, totalArs: 0 }, positions: [] }) },
    settingsRepository: { get: jest.fn(async (k) => (k === 'analysis.model' ? 'claude-opus-4-7' : null)) },
    instructionsRepository: {
      getActive: jest.fn().mockResolvedValue({ content: CONTENT, historyRowKey: 'h1', updatedAt: 't', ...instructionsStamp }),
    },
    allocationTargetsRepository: {
      getActive: jest.fn().mockResolvedValue(
        targetsDoc === undefined ? { ...targets(), framework: { version: '3.3.1', sha256: SHA } } : targetsDoc
      ),
    },
    clock: () => new Date('2026-12-18T21:00:00Z'),
    requireManagedFramework,
  });
  return { useCase, repository, llmClient };
}

describe('GenerateWeeklyAnalysis — framework stamp and sync guard', () => {
  it('stamps the version and both hashes on the completed row', async () => {
    const { useCase, repository } = build();
    const a = await useCase.execute({ targetDate: '2026-12-18' });
    expect(a.status).toBe('completed');
    const saved = repository.upsert.mock.calls[0][0];
    expect(saved.frameworkVersion).toBe('3.3.1');
    expect(saved.frameworkSha256).toBe(SHA);
    expect(saved.targetsFrameworkSha256).toBe(SHA);
  });

  it('sends the document without the targets JSON to the model', async () => {
    const { useCase, llmClient } = build();
    await useCase.execute({ targetDate: '2026-12-18' });
    const { systemPrompt } = llmClient.submitAnalysis.mock.calls[0][0];
    expect(systemPrompt).not.toMatch(/```json targets/);
    expect(systemPrompt).not.toMatch(/"concentrationCaps"/);
    expect(systemPrompt).toMatch(/\| US \| ETF_US \| 60% \|/);
  });

  it('fails before the model call when the targets row carries another hash', async () => {
    const { useCase, llmClient, repository } = build({
      targetsDoc: { ...targets(), framework: { version: '3.3', sha256: 'f'.repeat(64) } },
    });
    const a = await useCase.execute({ targetDate: '2026-12-18' });
    expect(a.status).toBe('failed');
    expect(a.errorMessage).toMatch(/^framework out of sync: instructions are v3\.3\.1/);
    expect(llmClient.submitAnalysis).not.toHaveBeenCalled();
    expect(repository.upsert.mock.calls[0][0].frameworkSha256).toBe(SHA);
  });

  it('fails when the instructions are managed but the targets row has no stamp', async () => {
    const { useCase, llmClient } = build({ targetsDoc: targets() });
    const a = await useCase.execute({ targetDate: '2026-12-18' });
    expect(a.errorMessage).toMatch(/framework out of sync/);
    expect(llmClient.submitAnalysis).not.toHaveBeenCalled();
  });

  it('fails before the model call when the instructions are not framework-managed', async () => {
    const { useCase, llmClient } = build({ instructionsStamp: {}, targetsDoc: targets() });
    const a = await useCase.execute({ targetDate: '2026-12-18' });
    expect(a.status).toBe('failed');
    expect(a.errorMessage).toMatch(/^framework not managed/);
    expect(llmClient.submitAnalysis).not.toHaveBeenCalled();
  });

  it('lets unmanaged instructions through only when the guard is switched off', async () => {
    const { useCase, llmClient } = build({ instructionsStamp: {}, targetsDoc: targets(), requireManagedFramework: false });
    const a = await useCase.execute({ targetDate: '2026-12-18' });
    expect(a.status).toBe('completed');
    expect(llmClient.submitAnalysis).toHaveBeenCalledTimes(1);
    expect(a.frameworkVersion).toBeNull();
  });
});

describe('container wiring', () => {
  it('builds GenerateWeeklyAnalysis with the managed-framework guard on', () => {
    const container = require('../../../../../src/application/di/container');
    const spies = ['getAnalysisRepository', 'getLLMClient', 'getMacroContextProvider', 'getGetPortfolioSummary',
      'getSettingsRepository', 'getInstructionsRepository', 'getAllocationTargetsRepository', 'getGetCalendarEvents']
      .map((m) => jest.spyOn(container, m).mockReturnValue({}));
    const uc = container.getGenerateWeeklyAnalysis();
    expect(uc._requireManagedFramework).toBe(true);
    spies.forEach((s) => s.mockRestore());
  });
});
