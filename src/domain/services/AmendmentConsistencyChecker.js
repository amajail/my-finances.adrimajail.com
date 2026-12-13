/**
 * AmendmentConsistencyChecker
 *
 * Pure domain service run on every weekly-analysis result, before it is saved.
 * It catches the two ways a framework amendment can get lost:
 *
 *   1. `body-mentions-amendment` — the narrative (summary or markdownBody)
 *      refers to an amendment ("see the framework amendment below") but the
 *      structured `amendments` array is empty. Sentences that only say there
 *      is no amendment ("No framework amendments this week") do not count.
 *   2. `out-of-rule-without-amendment` — an order has `outOfRule: true` but no
 *      `ruleRef`, or no amendment whose `rule` names that ruleRef.
 *
 * The caller logs a warning and re-runs the model once when problems are found.
 */

const MENTION = /amendment/i;
// A sentence that mentions amendments only to say there are none.
const NEGATED = /\b(no|none|not|without|nothing)\b/i;

/** Lowercase and drop everything but letters, digits and "§" for loose matching. */
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9§]+/g, '');
}

function sentences(text) {
  return String(text || '').split(/(?<=[.!?])\s+|\n+/);
}

class AmendmentConsistencyChecker {
  /**
   * @param {Object} result
   * @param {string} [result.summary]
   * @param {string} [result.markdownBody]
   * @param {Array<{symbol?:string, side?:string, outOfRule?:boolean, ruleRef?:string}>} [result.orders]
   * @param {Array<{rule?:string}>} [result.amendments]
   * @returns {{ ok: boolean, problems: Array<{ code: string, message: string }> }}
   */
  static check({ summary = '', markdownBody = '', orders = [], amendments = [] } = {}) {
    const problems = [];
    const list = Array.isArray(amendments) ? amendments : [];

    if (list.length === 0) {
      const mention = [...sentences(summary), ...sentences(markdownBody)]
        .find((s) => MENTION.test(s) && !NEGATED.test(s));
      if (mention) {
        problems.push({
          code: 'body-mentions-amendment',
          message: `The narrative mentions an amendment but \`amendments\` is empty: "${mention.trim().slice(0, 160)}"`,
        });
      }
    }

    const rules = list.map((a) => norm(a && a.rule)).filter(Boolean);
    (Array.isArray(orders) ? orders : []).forEach((o, i) => {
      if (!o || o.outOfRule !== true) return;
      const label = `order ${i} (${o.side || '?'} ${o.symbol || '?'})`;
      const ref = norm(o.ruleRef);
      if (!ref) {
        problems.push({ code: 'out-of-rule-without-amendment', message: `${label} is outOfRule but has no ruleRef.` });
        return;
      }
      const matched = rules.some((r) => r.includes(ref) || ref.includes(r));
      if (!matched) {
        problems.push({
          code: 'out-of-rule-without-amendment',
          message: `${label} is outOfRule (ruleRef "${o.ruleRef}") but no amendment names that rule.`,
        });
      }
    });

    return { ok: problems.length === 0, problems };
  }
}

module.exports = AmendmentConsistencyChecker;
