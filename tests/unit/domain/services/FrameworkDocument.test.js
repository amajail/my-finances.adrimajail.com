const FD = require('../../../../src/domain/services/FrameworkDocument');
const { doc, targets } = require('../../../fixtures/frameworkDocument');

const fields = (r) => r.errors.map((e) => e.message).join(' | ');

describe('FrameworkDocument.validate', () => {
  it('accepts a well-formed document and returns version, targets, sha256', () => {
    const r = FD.validate(doc());
    expect(r.errors).toEqual([]);
    expect(r.valid).toBe(true);
    expect(r.version).toBe('3.3.1');
    expect(r.targets.buckets).toHaveLength(2);
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hash ignores CRLF and surrounding whitespace', () => {
    const d = doc();
    expect(FD.hash(`\n${d.replace(/\n/g, '\r\n')}  `)).toBe(FD.hash(d));
  });

  it('rejects targets that do not sum to 100', () => {
    const t = targets();
    t.buckets[0].classes[0].targetPct = 55;
    const r = FD.validate(doc({ targetsJson: JSON.stringify(t), table: ['| US | ETF_US | 55% |', '| US | EQUITY_US | 30% |', '| ARG | CASH_USD | 10% |'] }));
    expect(r.valid).toBe(false);
    expect(fields(r)).toMatch(/sum to 100 \(got 95\)/);
  });

  it('rejects a cap that names an unknown class key', () => {
    const t = targets();
    t.concentrationCaps[1].match = { classKey: 'NOPE' };
    expect(fields(FD.validate(doc({ targetsJson: JSON.stringify(t) })))).toMatch(/unknown class key "NOPE"/);
  });

  it('rejects a bucket-scoped cap without an existing bucketKey', () => {
    const t = targets();
    t.concentrationCaps[0].bucketKey = 'nowhere';
    expect(fields(FD.validate(doc({ targetsJson: JSON.stringify(t) })))).toMatch(/requires the key of an existing bucket/);
  });

  it('rejects duplicate class keys and softPct > hardPct', () => {
    const t = targets();
    t.buckets[1].classes[0].key = 'ETF_US';
    t.concentrationCaps[0].softPct = 20;
    const msg = fields(FD.validate(doc({ targetsJson: JSON.stringify(t) })));
    expect(msg).toMatch(/duplicate class key "ETF_US"/);
    expect(msg).toMatch(/softPct \(20\) must not exceed hardPct \(12\)/);
  });

  it('rejects unknown properties, asset types and brokers (schema mirror)', () => {
    const t = targets();
    t.extra = true;
    t.buckets[0].classes[0].membership.assetTypes = ['crypto'];
    t.buckets[0].classes[0].membership.brokers = ['nobroker'];
    const r = FD.validate(doc({ targetsJson: JSON.stringify(t) }));
    const msg = fields(r);
    expect(r.errors.map((e) => e.field)).toContain('targets.extra');
    expect(msg).toMatch(/must be one of: stock/);
    expect(msg).toMatch(/must be one of: galicia/);
  });

  it('rejects invalid JSON, a missing block, and two blocks', () => {
    expect(fields(FD.validate(doc({ targetsJson: '{ not json' })))).toMatch(/not valid JSON/);
    expect(fields(FD.validate(doc().replace(/```json targets[\s\S]*?```\n/, '')))).toMatch(/missing the ```json targets block/);
    const two = doc({ extraBlock: `\`\`\`json targets\n${JSON.stringify(targets())}\n\`\`\`\n` });
    expect(fields(FD.validate(two))).toMatch(/exactly one is allowed/);
  });

  it('rejects a §2 table that disagrees with the block', () => {
    const r = FD.validate(doc({ table: ['| US | ETF_US | 61% |', '| US | EQUITY_US | 30% |', '| ARG | CASH_USD | 10% |'] }));
    expect(fields(r)).toMatch(/table says ETF_US 61% but the targets block says 60%/);
  });

  it('rejects a §2 class missing from the block, and a block class missing from §2', () => {
    const r = FD.validate(doc({ table: ['| US | ETF_US | 60% |', '| US | MYSTERY | 30% |', '| ARG | CASH_USD | 10% |'] }));
    const msg = fields(r);
    expect(msg).toMatch(/table class MYSTERY \(30%\) has no matching class/);
    expect(msg).toMatch(/"EQUITY_US" \(30%\) is missing from the §2 table/);
  });

  it('matches §2 classes to block keys case- and separator-insensitively', () => {
    const t = targets();
    t.buckets[0].classes[0].key = 'etf-us';
    t.concentrationCaps[1].match = { classKey: 'EQUITY_US' };
    expect(FD.validate(doc({ targetsJson: JSON.stringify(t) })).errors).toEqual([]);
  });

  it('requires an H1 version and a matching first changelog line', () => {
    expect(fields(FD.validate(doc().replace(/^# .*$/m, '# Portfolio Framework')))).toMatch(/must carry a version/);
    expect(fields(FD.validate(doc({ changelogVersion: '3.3' })))).toMatch(/names v3.3 but the H1 says v3.3.1/);
  });

  it('requires a version higher than the active one, except for restores', () => {
    expect(fields(FD.validate(doc(), { activeVersion: '3.3.1' }))).toMatch(/must be higher than the active v3.3.1/);
    expect(FD.validate(doc(), { activeVersion: '3.4', allowOlderVersion: true }).valid).toBe(true);
    expect(FD.validate(doc(), { activeVersion: '3.3' }).valid).toBe(true);
  });

  it('rejects documents over the size cap', () => {
    const big = doc() + 'x'.repeat(FD.MAX_BYTES);
    expect(fields(FD.validate(big))).toMatch(/exceeds 262144 bytes/);
  });

  it('rejects empty content', () => {
    expect(FD.validate('   ').valid).toBe(false);
  });
});

describe('FrameworkDocument helpers', () => {
  it('stripTargetsBlock removes the JSON but keeps the §2 table and following sections', () => {
    const stripped = FD.stripTargetsBlock(doc());
    expect(stripped).not.toMatch(/```json targets/);
    expect(stripped).not.toMatch(/"buckets"/);
    expect(stripped).toMatch(/\| US \| ETF_US \| 60% \|/);
    expect(stripped).toMatch(/## 3\. Concentration caps/);
    expect(stripped).not.toMatch(/\n{3,}/);
  });

  it('stripTargetsBlock leaves documents without a block untouched', () => {
    const s = '# Doc\n\n```json\n{"a":1}\n```\n';
    expect(FD.stripTargetsBlock(s)).toBe(s);
  });

  it('compareVersions treats missing parts as zero', () => {
    expect(FD.compareVersions('3.3', '3.3.0')).toBe(0);
    expect(FD.compareVersions('3.10', '3.9')).toBeGreaterThan(0);
    expect(FD.compareVersions('3.3', '3.3.1')).toBeLessThan(0);
  });
});
