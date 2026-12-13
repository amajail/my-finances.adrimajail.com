const SaveFramework = require('../../../../../src/application/use-cases/instructions/SaveFramework');
const SaveInstructions = require('../../../../../src/application/use-cases/instructions/SaveInstructions');
const GetFramework = require('../../../../../src/application/use-cases/instructions/GetFramework');
const InstructionsHistoryEntry = require('../../../../../src/domain/entities/InstructionsHistoryEntry');
const FD = require('../../../../../src/domain/services/FrameworkDocument');
const logger = require('../../../../../src/shared/logging');
const { ValidationError } = require('../../../../../src/shared/errors');
const { doc } = require('../../../../fixtures/frameworkDocument');

const TARGETS_KEY = 'analysis.allocationTargetsV1';

/** In-memory instructions + settings stores that record write order. */
function makeStores({ active = null, targetsRaw = null } = {}) {
  const writes = [];
  const settings = new Map(targetsRaw ? [[TARGETS_KEY, targetsRaw]] : []);
  let current = active;
  const instructionsRepository = {
    getActive: jest.fn(async () => current),
    saveActive: jest.fn(async (input) => {
      writes.push('instructions');
      const entry = new InstructionsHistoryEntry({
        id: '8000000000000-aaaa',
        content: input.content,
        timestamp: '2026-12-13T20:00:00.000Z',
        changeNote: input.changeNote,
        source: input.source,
        restoreOfRowKey: input.source === 'restore' ? input.restoreOfRowKey : null,
        frameworkVersion: input.framework && input.framework.version,
        frameworkSha256: input.framework && input.framework.sha256,
      });
      current = {
        content: input.content,
        historyRowKey: entry.id,
        updatedAt: entry.timestamp,
        frameworkVersion: entry.frameworkVersion,
        frameworkSha256: entry.frameworkSha256,
      };
      return entry;
    }),
    listHistory: jest.fn(),
    getHistoryEntry: jest.fn(),
  };
  const settingsRepository = {
    get: jest.fn(async (k) => (settings.has(k) ? settings.get(k) : null)),
    set: jest.fn(async (k, v) => { writes.push('targets'); settings.set(k, v); }),
  };
  const auditRepository = { append: jest.fn(async () => {}) };
  return { instructionsRepository, settingsRepository, auditRepository, settings, writes };
}

describe('SaveFramework', () => {
  it('writes the targets row then the instructions, both stamped with one hash, and audits', async () => {
    const s = makeStores({ active: { content: 'legacy prose', historyRowKey: 'h0', updatedAt: 't0' } });
    const uc = new SaveFramework(s);
    const content = doc();

    const out = await uc.execute({ content, changeNote: 'first managed version', _audit: { source: 'mcp', confirmationUsed: true } });

    const sha = FD.hash(content);
    expect(out).toMatchObject({ dryRun: false, noop: false, version: '3.3.1', previousVersion: null, sha256: sha });
    expect(s.writes).toEqual(['targets', 'instructions']);

    const stored = JSON.parse(s.settings.get(TARGETS_KEY));
    expect(stored.framework).toEqual({ version: '3.3.1', sha256: sha });
    expect(stored.buckets.map((b) => b.key)).toEqual(['us', 'arg']);

    expect(s.instructionsRepository.saveActive).toHaveBeenCalledWith(expect.objectContaining({
      content, source: 'edit', framework: { version: '3.3.1', sha256: sha },
    }));
    expect(s.auditRepository.append).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'save_framework', targetType: 'framework', targetId: 'v3.3.1', source: 'mcp', confirmationUsed: true,
    }));
  });

  it('dry run validates and diffs without writing', async () => {
    const s = makeStores({ active: { content: 'legacy prose', historyRowKey: 'h0', updatedAt: 't0' } });
    const out = await new SaveFramework(s).execute({ content: doc(), dryRun: true });
    expect(out).toMatchObject({ dryRun: true, valid: true, errors: [], noop: false, version: '3.3.1' });
    expect(out.diff.removed).toBe(1);
    expect(out.diff.unified).toMatch(/^-legacy prose$/m);
    expect(s.writes).toEqual([]);
    expect(s.auditRepository.append).not.toHaveBeenCalled();
  });

  it('dry run reports validation errors instead of throwing', async () => {
    const s = makeStores();
    const out = await new SaveFramework(s).execute({ content: doc({ table: ['| US | ETF_US | 50% |'] }), dryRun: true });
    expect(out.valid).toBe(false);
    expect(out.errors.length).toBeGreaterThan(0);
  });

  it('rejects an invalid document with a ValidationError and writes nothing', async () => {
    const s = makeStores();
    await expect(new SaveFramework(s).execute({ content: doc({ changelogVersion: '9.9' }) }))
      .rejects.toBeInstanceOf(ValidationError);
    expect(s.writes).toEqual([]);
  });

  it('is a no-op only when both the instructions and the targets row carry the same hash', async () => {
    const s = makeStores();
    const uc = new SaveFramework(s);
    await uc.execute({ content: doc() });
    s.writes.length = 0;

    const again = await uc.execute({ content: doc() });
    expect(again.noop).toBe(true);
    expect(s.writes).toEqual([]);

    // Targets row overwritten out of band → re-save is NOT a no-op and heals it.
    s.settings.set(TARGETS_KEY, JSON.stringify({ version: 1, buckets: [] }));
    const healed = await uc.execute({ content: doc() });
    expect(healed.noop).toBe(false);
    expect(s.writes).toEqual(['targets', 'instructions']);
  });

  it('requires a version bump for edits but not for restores', async () => {
    const s = makeStores();
    const uc = new SaveFramework(s);
    await uc.execute({ content: doc({ version: '3.4' }) });

    await expect(uc.execute({ content: doc({ version: '3.3.1' }) })).rejects.toThrow(/invalid/);
    const restored = await uc.execute({ content: doc({ version: '3.3.1' }), source: 'restore', restoreOfRowKey: 'h-old' });
    expect(restored).toMatchObject({ noop: false, version: '3.3.1', previousVersion: '3.4' });
  });

  it('never logs document content', async () => {
    const spy = jest.spyOn(logger, 'info');
    const s = makeStores();
    await new SaveFramework(s).execute({ content: doc() });
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).not.toMatch(/Placeholder prose|buckets/);
  });
});

describe('SaveInstructions routing', () => {
  it('routes documents with a targets block through SaveFramework', async () => {
    const s = makeStores();
    const saveFramework = new SaveFramework(s);
    const uc = new SaveInstructions({ instructionsRepository: s.instructionsRepository, saveFramework });
    const out = await uc.execute({ content: doc() });
    expect(out).toEqual({ historyRowKey: '8000000000000-aaaa', timestamp: '2026-12-13T20:00:00.000Z', noop: false });
    expect(s.writes).toEqual(['targets', 'instructions']);
  });

  it('rejects a plain-prose save once the active document is framework-managed', async () => {
    const s = makeStores();
    const saveFramework = new SaveFramework(s);
    await saveFramework.execute({ content: doc() });
    const uc = new SaveInstructions({ instructionsRepository: s.instructionsRepository, saveFramework });
    await expect(uc.execute({ content: '# Just prose v9' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('keeps the legacy path for unmanaged prose', async () => {
    const s = makeStores({ active: { content: 'old', historyRowKey: 'h0', updatedAt: 't0' } });
    const uc = new SaveInstructions({ instructionsRepository: s.instructionsRepository, saveFramework: new SaveFramework(s) });
    await uc.execute({ content: 'new prose' });
    expect(s.writes).toEqual(['instructions']);
  });
});

describe('GetFramework', () => {
  it('reports managed + inSync after a framework save', async () => {
    const s = makeStores();
    await new SaveFramework(s).execute({ content: doc() });
    const out = await new GetFramework(s).execute({ includeContent: false });
    expect(out).toMatchObject({ managed: true, inSync: true, version: '3.3.1', hasTargetsBlock: true });
    expect(out.content).toBeUndefined();
  });

  it('reports not in sync when the targets stamp differs', async () => {
    const s = makeStores();
    await new SaveFramework(s).execute({ content: doc() });
    s.settings.set(TARGETS_KEY, JSON.stringify({ version: 1, buckets: [], framework: { version: '3.3', sha256: 'x' } }));
    expect((await new GetFramework(s).execute()).inSync).toBe(false);
  });
});
