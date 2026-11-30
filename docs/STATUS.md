# Polypbase status — November 28, 2026

## Repository and production

- Production runs `d5feaff` since the evening of November 28, 2026 (PR #67, i18n follow-ups, and PR #68, planned weekday). Migration `cultures.0026` was applied with the dedicated migrator, with a backup taken before.
- Earlier that day, the normal deploy correctly refused the pending migration, but the live checkout had already moved forward and had to be restored by hand. A fix is in progress (deploy schema check PR).
- `main` has moved since then. Merged and not deployed yet: PR #69 (box search status filter) and PR #71 (faster CI). Open: PR #70 (chart rework).
- Backup broker: the code no longer requires a per-commit approval (PR #55), and the one-time root cutover on the VM was done on November 28, 2026: root-installed broker with retention, plus the versioned systemd unit. The old per-deploy approval step no longer applies.
- CI and local Python follow production: 3.13. Node 22. TypeScript strict mode is on.
- Local PR helpers: `scripts/pr_tools.ps1`, documented in the [local pull request workflow](operations/local-pr-workflow.md).
- [Full prior status history](archive/etat-historique-2026-10-14_2026-11-16.md) and [deployment rules](operations/deployment-operations.md).

## Work in progress

- Weekly record tracking backend: anomalies and Overview counters. Being built; not available in the app.
- Translation follow-ups: AI-written EN and JA text is marked for review.
- Backup retention: in progress.
- Review-sheet sync: planned; not built yet.

## Code reviewed for PR4

| Domain | Availability and limits |
|---|---|
| Administration | Team, Inventory, Species, Locations, Exchanges, and History on desktop. The former Shared References and Institutions sections are no longer part of the workflow. |
| Boxes | DNA validation via a declared, revocable link without inheritance; old Local IDs and historical revisions have separate registries. |
| Exchanges | Propose and view a donation in React, without accepting it or executing a transfer. External sharing is read-only via the API, with no React screen; CSV v1 was retired. |
| Species | Institutional catalog and detail pages are available. Existing species are managed explicitly even without a profile; implicit resolution was retired (`410` after authorization). AAA preview via the API; application is internal only. |
| Measurements | Restricted API applies exact-date imports; no React workflow. A week without an exact day cannot be persisted. |
| Probes | iMinilide collection and the four-hour check exist in code; physical connectivity and the production timer are unverified. |
| Demo | Isolated foundation only; no authorization to use a real snapshot or open access. |

## Decisions or checks still needed

- The schema actually in service was not rechecked. Verify the earlier HSTS observations, probes, and backups separately; do not assume they were resolved or are still current.
- Before enabling week-only precision, decide ordering around subculture, handling of unresolved scientific states, and location and temperature assignment without inference.
- Before enabling donation acceptance, decide stock and status policies, destination materialization, and history access.
- Weekly CSV export: a box week can now hold a bonus initial count plus a regular record; what the weekly wide CSV cell shows in that case is undecided (regular record, bonus, extra initial-count columns, or a separate listing). See [exports](reference/imports-exports-transfers.md#current-exports).
- The [one-off campaign records](archive/README.md) are historical evidence, not procedures to rerun. Removing their tools does not verify production data. Any new data recovery requires its own evidence and approval.

See the [durable decisions](DECISIONS.md) and [domain references](INDEX.md).
