const AmendmentConsistencyChecker = require('../../../../src/domain/services/AmendmentConsistencyChecker');

const amendment = (rule = '§5 EMBI+ > 800 bp/30d') => ({
  rule, change: 'New wording.', rationale: 'Why.', evidence: 'Data.',
});
const order = (extra = {}) => ({ broker: 'galicia', symbol: 'SYMBOL', side: 'sell', ...extra });

describe('AmendmentConsistencyChecker', () => {
  it('passes a clean result with no amendments and no mention', () => {
    const r = AmendmentConsistencyChecker.check({ summary: 'Hold.', markdownBody: 'Nothing fired.', orders: [], amendments: [] });
    expect(r).toEqual({ ok: true, problems: [] });
  });

  it('flags a body that refers to an amendment while amendments is empty (the 2026-11-21 case)', () => {
    const r = AmendmentConsistencyChecker.check({
      markdownBody: 'I am routing this week\'s cash to SHV; see the framework amendment below.',
      amendments: [],
    });
    expect(r.ok).toBe(false);
    expect(r.problems[0].code).toBe('body-mentions-amendment');
    expect(r.problems[0].message).toContain('see the framework amendment below');
  });

  it('flags a mention in the summary too', () => {
    const r = AmendmentConsistencyChecker.check({ summary: 'One framework amendment proposed.', markdownBody: 'x', amendments: [] });
    expect(r.problems.map((p) => p.code)).toEqual(['body-mentions-amendment']);
  });

  it.each([
    'No framework amendments this week.',
    'There is nothing to amend; no amendment needed.',
    'Amendments: none.',
  ])('does not flag a sentence that says there is no amendment: %s', (text) => {
    expect(AmendmentConsistencyChecker.check({ markdownBody: text, amendments: [] }).ok).toBe(true);
  });

  it('accepts a mention when amendments is populated', () => {
    const r = AmendmentConsistencyChecker.check({ markdownBody: 'See the amendment below.', amendments: [amendment()] });
    expect(r.ok).toBe(true);
  });

  it('flags an outOfRule order with no ruleRef', () => {
    const r = AmendmentConsistencyChecker.check({ orders: [order({ outOfRule: true })], amendments: [amendment()] });
    expect(r.problems).toEqual([expect.objectContaining({ code: 'out-of-rule-without-amendment' })]);
    expect(r.problems[0].message).toContain('no ruleRef');
  });

  it('flags an outOfRule order whose ruleRef has no matching amendment', () => {
    const r = AmendmentConsistencyChecker.check({
      orders: [order({ outOfRule: true, ruleRef: '§6 T-bill vehicle order' })],
      amendments: [amendment('§5 EMBI+ > 800 bp/30d')],
    });
    expect(r.ok).toBe(false);
    expect(r.problems[0].message).toContain('§6 T-bill vehicle order');
  });

  it('matches ruleRef to amendment.rule ignoring case, spacing and punctuation', () => {
    const r = AmendmentConsistencyChecker.check({
      orders: [order({ outOfRule: true, ruleRef: '§5 embi+ >800bp / 30d' })],
      amendments: [amendment('§5 EMBI+ > 800 bp/30d (tightening branch)')],
    });
    expect(r.ok).toBe(true);
  });

  it('ignores orders that are not outOfRule', () => {
    const r = AmendmentConsistencyChecker.check({ orders: [order({ outOfRule: false }), order()], amendments: [] });
    expect(r.ok).toBe(true);
  });

  it('reports every problem at once', () => {
    const r = AmendmentConsistencyChecker.check({
      markdownBody: 'See the amendment below.',
      orders: [order({ outOfRule: true, ruleRef: '§4 Dust' })],
      amendments: [],
    });
    expect(r.problems.map((p) => p.code)).toEqual(['body-mentions-amendment', 'out-of-rule-without-amendment']);
  });

  it('tolerates missing input', () => {
    expect(AmendmentConsistencyChecker.check()).toEqual({ ok: true, problems: [] });
  });
});
