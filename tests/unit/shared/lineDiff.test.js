const { lineDiff } = require('../../../src/shared/utils/lineDiff');

describe('lineDiff', () => {
  it('returns an empty diff for identical text', () => {
    expect(lineDiff('a\nb', 'a\nb')).toEqual({ added: 0, removed: 0, unified: '' });
  });

  it('produces unified hunks with context', () => {
    const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('\n');
    const after = ['1', '2', '3', 'four', '5', '6', '7', '8', '9'].join('\n');
    const d = lineDiff(before, after, { context: 1 });
    expect(d.added).toBe(1);
    expect(d.removed).toBe(1);
    expect(d.unified).toBe(['@@ -3,3 +3,3 @@', ' 3', '-4', '+four', ' 5'].join('\n'));
  });

  it('merges nearby changes into one hunk and keeps distant ones apart', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l2', 'X').replace('l4', 'Y').replace('l17', 'Z');
    const d = lineDiff(before, after, { context: 1 });
    expect(d.unified.match(/^@@/gm)).toHaveLength(2);
  });

  it('handles empty inputs', () => {
    expect(lineDiff('', 'a\nb')).toMatchObject({ added: 2, removed: 0 });
    expect(lineDiff('a', '')).toMatchObject({ added: 0, removed: 1 });
  });
});
