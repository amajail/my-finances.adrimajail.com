/**
 * Placeholder framework document for tests. Generic class names and
 * placeholder symbols only — no real targets or holdings (constitution §I).
 */

function targets(over = {}) {
  return {
    version: 1,
    buckets: [
      {
        key: 'us',
        label: 'US',
        classes: [
          { key: 'ETF_US', label: 'US ETFs', targetPct: 60, membership: { assetTypes: ['etf'], symbols: [], brokers: ['ibkr'] } },
          { key: 'EQUITY_US', label: 'US equities', targetPct: 30, membership: { assetTypes: ['stock'], symbols: [], brokers: [] } },
        ],
      },
      {
        key: 'arg',
        label: 'ARG',
        classes: [
          { key: 'CASH_USD', label: 'Cash USD', targetPct: 10, membership: { assetTypes: ['cash'], symbols: [], brokers: [] } },
        ],
      },
    ],
    concentrationCaps: [
      { label: 'SYM_A single name', scope: 'bucket', bucketKey: 'us', match: { symbol: 'SYM_A' }, softPct: 10, hardPct: 12 },
      { label: 'EQUITY_US class', scope: 'portfolio', match: { classKey: 'EQUITY_US' }, softPct: 30, hardPct: 35 },
    ],
    ...over,
  };
}

function doc({
  version = '3.3.1',
  changelogVersion = version,
  table = [
    '| US | ETF_US | 60% |',
    '| US | EQUITY_US | 30% (class hard cap 35%) |',
    '| ARG | CER_BOND (incl. LECAP) | 0% — tactical only |',
    '| ARG | CASH_USD | 10% |',
    '| OffSystem | PHYSICAL_USD_CASH | no target — earmarked |',
  ],
  targetsJson = JSON.stringify(targets(), null, 2),
  extraBlock = '',
} = {}) {
  return [
    `# Portfolio Framework v${version} (2026-12)`,
    '',
    `> **Changelog v${changelogVersion} (13/12/2026):** placeholder change.`,
    '',
    '> **Changelog v3.3 (13/12/2026):** older entry.',
    '',
    '## 1. Philosophy',
    '',
    'Placeholder prose.',
    '',
    '## 2. Target allocation',
    '',
    '| Bucket | Asset class | Target % |',
    '|---|---|---|',
    ...table,
    '',
    '```json targets',
    targetsJson,
    '```',
    '',
    extraBlock,
    '## 3. Concentration caps',
    '',
    'Placeholder caps prose.',
    '',
  ].join('\n');
}

module.exports = { targets, doc };
