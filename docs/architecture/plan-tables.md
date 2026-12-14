# Strategic-plan tables

Split out of `CLAUDE.md` so the detail is read on demand rather than loaded into
every session. Nothing in the app consumes these tables yet — they exist for a
future rebalance evaluator. If a task touches them, start here.

## Tables

Versioned per `docs/metaprompt-rebalance-plan.md` §2/§7 (gitignored — owner-private).
TypeScript models live in `src/domain/plan/plan-entities.d.ts`.

| Table | Notes |
|---|---|
| `portfolioTargetAllocations` | target weights per bucket |
| `portfolioDeployRules` | deployment rules for incoming cash |
| `portfolioPlanVersions` | pk `versions`; exactly one row has `isActive` true |

Written by `scripts/seed-plan-version.js`, which reads the gitignored
`scripts/plan-version.local.json` (template: `scripts/plan-version.example.json`).

## Not to be confused with the weekly-analysis targets

The weekly analysis computes drift and caps from a **separate** document:
`portfolioSettings` row `analysis.allocationTargetsV1` (feature 010 schema).
That row is derived from the ```` ```json targets ```` block in §2 of the
framework document and written only by `SaveFramework` (see below).

Changing `portfolioTargetAllocations` therefore has no effect on the weekly
analysis, and vice versa. This is the single most common confusion about these
tables.

## Weekly-analysis instructions document (the framework)

The weekly-analysis system prompt lives in `portfolioSettings` row
`analysis.instructionsV1`, with revision history in `portfolioInstructionsHistory`.
Its content is the owner's portfolio framework: one markdown document whose §2
carries a ```` ```json targets ```` block. The app database is the only copy.

The only write path is `SaveFramework` — `PUT /api/framework` or the
`save_framework` MCP tool (a dry run unless confirmed). Each save validates the
document and writes the targets row and the instructions row together, stamped
with the same version and sha256. Restores (`restore_framework_version`, or the
dashboard's Restore button) take the same path.

Locked paths: `PUT /api/instructions` and `PUT /api/settings/{key}` for
`analysis.instructionsV1` / `analysis.allocationTargetsV1` answer 409. A weekly
run fails before the model call if the instructions carry no framework stamp,
or if the instructions and targets stamps differ.

