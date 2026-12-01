# Polypbase status — November 30, 2026

## Repository and production

- Production runs `d732bb4` since the evening of November 30, 2026 (PR #93, which removes the cabinet salinity from the box header). No migration. Health checks all returned 200 and the four services are active. The previous version was the 20:50 deploy below.
- Earlier that evening, at about 20:50, production moved to `9b6945138edd260427f11cc59888e81a9ecb146f`, the merge commit of PR #91 (after PR #69 to #78, PR #81 to #89, and PR #91). No migration. This was the first deploy with the staged order from PR #74: the target commit is staged, built, and checked, `migrate --plan` and `--check` run before the backup, and only then does the live release change.
- Before that, production ran `d5feaff` since the evening of November 28, 2026 (PR #67, i18n follow-ups, and PR #68, planned weekday). Migration `cultures.0026` was applied with the dedicated migrator, with a backup taken before.
- On November 28, the normal deploy correctly refused the pending migration, but the live checkout had already moved forward and had to be restored by hand. The fix is now deployed (PR #74).
- Deploys still report non-blocking warnings: EBADENGINE, because the VM builds with Node 20 while CI uses Node 22; and Django `security.W004`, because HSTS is already sent by nginx.
- Still pending on the VM: apply the nginx template from PR #87; enable error e-mails from PR #81 (`DJANGO_ADMINS`); install the ops alerts from PR #84; and Node 22.
- Open PRs waiting for a migration session on the new migration broker (being written), not the old dedicated migrator: PR #79 (`measurements.0020`) and PR #80 (`accounts.0009`).
- Backup broker: the code no longer requires a per-commit approval (PR #55), and the one-time root cutover on the VM was done on November 28, 2026: root-installed broker with retention (PR #65), plus the versioned systemd unit. The old per-deploy approval step no longer applies.
- CI and local Python follow production: 3.13. Node 22. TypeScript strict mode is on.
- Local PR helpers: `scripts/pr_tools.ps1`, documented in the [local pull request workflow](operations/local-pr-workflow.md).
- [Full prior status history](archive/etat-historique-2026-10-14_2026-11-16.md) and [deployment rules](operations/deployment-operations.md).

## Work in progress

- Weekly record tracking: the server-side weekly status and the bulk planned-weekday endpoint are deployed (PR #73); the planned weekday on the box page and the transplant checkbox are deployed (PR #88). The overview / planning screen is not built yet.
- Translation follow-ups: AI-written EN and JA text is marked for review.
- Review-sheet sync: built and merged (PR #76); the Google setup is not done yet, so it only runs a dry-run.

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
- The [one-off campaign records](archive/README.md) are historical evidence, not procedures to rerun. Removing their tools does not verify production data. Any new data recovery requires its own evidence and approval.

See the [durable decisions](DECISIONS.md) and [domain references](INDEX.md).
