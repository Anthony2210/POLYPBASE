# Polypbase status — December 9, 2026

## Repository and production

- Production runs `79e00d6` since December 9, 2026, the merge of PR #137. The previous production version was `aa02693`, deployed on December 2, 2026.
- Migrations applied on December 9 through the migration broker: `cultures.0027_box_planned_weekday_change` and `taxonomy.0016_provenance_locations`. The broker was reinstalled from `79e00d6`, which contains the PR #117 changes, and its first real apply succeeded.
- The nginx template was applied with the Host guard and the default servers: an unknown host receives no response (`return 444`), as documented in [deployment and operations](operations/deployment-operations.md#https).
- Ops in place since December 3: error e-mails through `DJANGO_ADMINS`, systemd failure alerts for the backup and iMinilide services, and the probe freshness timer, as documented in [ops alerts](operations/ops-alerts.md).
- Main changes merged between `aa02693` and `79e00d6`, from the PR titles:
  - Overview weekly planning: server weekly status (#121), dated planned-weekday history (#131), and planned-weekday editing from the overview (#138); bonus records stay out of the weekly slot (#130), and the loaded overview survives the scoped bootstrap (#129).
  - Box page and history: validated header mockups (#137), a dedicated header component with fluid fields (#123), aligned dialog identity summaries (#143), overview movement and temperature chart alignment (#115), restored movement markers (#116), and box-history markers and temperature fill (#139).
  - Species: provenance codes managed by collection location (#126) and a member-facing species page for all members (#140).
  - Sharing and zones: donation decisions recorded (#127) and remaining foreign-zone visibility paths closed (#120).
  - Data and exports: data-health write paths corrected and legacy rows classified (#118); missing weekly preview counts preserved (#132).
  - i18n: sheet range encoding and Google status (#122), the sheet read fields mask (#125), the translation sheet review layout (#135), and missing Japanese translations (#136).
  - UI foundation: the labo net (#119), CSS ownership rules (#124), palette and semantic color roles (#133), and dead and duplicate styles (#114).
  - Operations: ops follow-ups after the December 3 VM session (#117), and the Django HSTS check silenced because nginx sends HSTS (#128).
  - Tests and dependencies: sliding session expiry (#141, #142); Lighthouse 13.7.0 and the npm and Python minor dependency groups (#101, #108, #109).
- Backup broker: the code no longer requires a per-commit approval (PR #55), and the one-time root cutover on the VM was done on November 28, 2026: root-installed broker with retention (PR #65), plus the versioned systemd unit. The old per-deploy approval step no longer applies.
- CI and local Python follow production: 3.13. Node 22. TypeScript strict mode is on.
- Local PR helpers: `scripts/pr_tools.ps1`, documented in the [local pull request workflow](operations/local-pr-workflow.md).
- [Full prior status history](archive/etat-historique-2026-10-14_2026-11-16.md) and [deployment rules](operations/deployment-operations.md).

## Work in progress

- PR #134 (donation identity link, with migrations `cultures.0028` and `cultures.0029`) is reviewed and green but not merged. It will ship with the next deploy.
- Data-health follow-ups, counts only: 2 inactive boxes with a location; 24 zero-length location periods from the old import; 74 audit entries referencing missing movements; and 11 unclassified movements from September–October 2026. These are recorded for triage and are not repaired automatically. On December 14 the 74 audit entries were identified as deleted test movements and classified as a known legacy warning (see [Decisions](DECISIONS.md)); the 11 unclassified movements are the expected pre-`cultures.0013` legacy set.
- Translation follow-ups: AI-written EN and JA text is marked for review.
- Review-sheet sync: built and merged; the Google setup is not done yet, so it only runs a dry-run.

## Code reviewed for PR4

| Domain | Availability and limits |
|---|---|
| Administration | Team, Inventory, Species, Locations, Exchanges, and History on desktop. The former Shared References and Institutions sections are no longer part of the workflow. |
| Boxes | DNA validation via a declared, revocable link without inheritance; old Local IDs and historical revisions have separate registries. |
| Exchanges | Propose and view a donation in React, without accepting it or executing a transfer. Acceptance, reception, and access are decided but not implemented. External sharing is read-only via the API, with no React screen; CSV v1 was retired. |
| Species | Institutional catalog and detail pages are available, including a member-facing species page for all members (PR #140). Existing species are managed explicitly even without a profile; implicit resolution was retired (`410` after authorization). AAA preview via the API; application is internal only. |
| Measurements | Restricted API applies exact-date imports; no React workflow. A week without an exact day cannot be persisted. |
| Probes | iMinilide collection and the four-hour check exist in code; the freshness timer is in place, while physical connectivity remains unverified. |
| Demo | Isolated foundation only; no authorization to use a real snapshot or open access. |

## Decisions or checks still needed

- This update records the release, migration, nginx, and ops facts above. The full deployed schema, physical probe connectivity, and backup restores were not rechecked.
- Week-only precision remains disabled: decide ordering around subculture, handling of unresolved scientific states, and location and temperature assignment without inference before enabling it.
- The December 7 donation decisions (acceptance, reception, access, species, and provenance) are recorded but not implemented; do not treat them as available.
- The data-health counts above are follow-ups for triage, not resolved anomalies.
- The [one-off campaign records](archive/README.md) are historical evidence, not procedures to rerun. Removing their tools does not verify production data. Any new data recovery requires its own evidence and approval.

See the [durable decisions](DECISIONS.md) and [domain references](INDEX.md).
