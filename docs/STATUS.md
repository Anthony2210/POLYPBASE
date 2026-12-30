# Polypbase status — December 30, 2026

## Production

Production runs `000e4475`, merged as PR #274, since December 28. The five migrations `cultures.0034` through `cultures.0037` and `organizations.0004` were applied that day before deployment, after root reinstalled the migration broker. The audit journal projection was rebuilt twice after deployment; the second run changed nothing. These are operator-reported facts, not claims verified from the repository.

## Merged on `main`, not deployed

Since `000e4475`, merged work adds profile photos visible to eligible active colleagues and a choice of invitation email language (`accounts.0015_accountinvitation_email_language` and `accounts.0016_userprofilephoto`); reads donated-box history in the current institution; adds an all-boxes and an action view to inventory; and adds the AAA species-code change dialog. The remaining merged work mainly moves UI styles into their owning modules and improves dialogs, loaders, QR, and navigation.

The next ordinary deployment is not scheduled. PR #236 needs its own exceptional migration window after that deployment; do not treat it as part of the ordinary release.

## Work in progress

- #236: per-institution code namespaces. Open, with exceptional migrations `taxonomy.0019_per_institution_strain_code_namespace` and `cultures.0038_per_institution_code_namespaces` on its branch. Not merged or available from `main`.
- #286: store reconstructed historical movements. Open; storage and import only, with no reader cutover.
- #277: movement correction and removal screen; #276: box-family timeline. Both are open.

## Availability by domain on `main`

| Domain | Available and limits |
|---|---|
| Administration and boxes | Desktop Administration includes Team, Inventory, Species, Locations, Transfers, and History. Box lifecycle, records, inventory, and history are available. Inactive-status repair has a desktop Admin dialog opened from the box page. Movement removal has backend routes but no screen; its screen is still in progress. |
| Donations and sharing | A screen can propose donations and read proposal details. Accepting and handing over a donation have backend routes but no screen. The current institution can read donated-box history. External sharing remains read-only; do not infer a full transfer-history workflow from the read API. |
| Species | The member-facing species page and Admin species workflow are available. Admins can preview and apply AAA code changes. |
| Measurements and probes | Exact-date records, temperature history, and probe collection/check code exist. Week-only record storage is not enabled. Physical probe connectivity is not verified here. |
| Exports and imports | The weekly CSV export and restricted exact-date import service exist. The measurement import panel is not mounted in the active React UI; its presence in code is not an available user workflow. |

## Checks still needed

- Schedule and verify the next ordinary deployment; separately plan the exceptional #236 migration window after it.
- Recheck the deployed schema and application version when release work is scheduled. This page does not verify physical probe connectivity or a backup restore.
- Review the open PRs and their migration ordering before any release decision.

The previous December 9 snapshot is preserved in [the archive](archive/status-2026-12-09.md). See [durable decisions](DECISIONS.md), [domain references](INDEX.md), and [deployment operations](operations/deployment-operations.md) for current contracts and procedures.
