# Frontend i18n deduplication and removal batch

Baseline: `dc1a47710d95b808a3fbe6e3fde0249b5a636a3d` (`origin/main` after PR #94). Review: [draft PR #110](https://github.com/Anthony2210/POLYPBASE/pull/110).

## Merges

The baseline had 103 groups (262 keys) with byte-identical FR and EN string values. Call sites, not just text, determined whether to share a key. The batch merged 47 groups into [`common.ts`](../../frontend/src/i18n/sections/common.ts): 36 groups have one surviving key, and 11 have a shared subgroup but still have separate entries. There are 107 source entries in the 47 merges and 47 shared results, for a net reduction of 60 keys. In 13 cases the existing recipient key moved to `common.ts` without being renamed.

Examples: `commonRetry` covers five retry controls; `commonTryAgain` covers four retry controls with different EN wording and stays separate. `zoneLabel` now covers the same laboratory location in the inventory, creation forms, and label filters. The inventory and detail labels for the latest biological record share `commonLatestRecord`. Manual salinity and temperature forms share `commonMeasurementDate`, not the audit, record history, DNA, or donation date labels. The location-assignment forms share `commonLastKnownLocation` and preserve the existing English fallback in Japanese.

The [versioned mapping](../../frontend/src/i18n/key-retirements.json) lists all 94 retired aliases and all 367 dead keys. A destination other than `removed` is the canonical key to report to Sheet reviewers; `removed` means there is no replacement. A validated EN or JA result keeps a matching member's reviewer role and source hash. The migration does not refresh stale approval hashes or add Japanese where every member used the English fallback.

### Groups still split

Each row lists the surviving keys or subgroups. `JA fallback` means at least one key still renders EN while another renders explicit JA. `JA differs` means explicit JA values differ. When there is both a copy distinction and a context distinction, either is sufficient to block another merge.

| Surviving keys | Why separate |
| --- | --- |
| `manageColStatus`, `boxInventoryStatus`, `auditMetaStatus` | Membership and invitations, box lifecycle, and generic audit metadata. |
| `commonMemberUser`, `auditObjectUser` | A managed member or invitee versus the audit object type. |
| `manageStatusActive`, `auditMetaActive` | Membership filter versus audit field label. |
| `boxInventoryAllYears`, `historyAllYears` | Box creation-year filter versus biological record-year filter. |
| `commonBox`, `auditObjectBox`, `auditValueBox`, `speciesStrainBoxColumn`, `subcultureChild` | Box identifier, audit object/value taxonomy, retained species column, and child box label; JA fallback on the retained entry. |
| `boxInventoryBoxes`, `speciesDetailBoxes` | JA fallback. |
| `zoneLabel`, `auditMetaLocation`, `auditObjectThermalZone`, `adminProbeLocation` | Location selection or listing, audit field/object type, and deferred probe setup. |
| `commonBoxSearch`, `shareSearch`, `speciesCatalogSearch` | JA fallback and different search scopes (boxes, sharing, species). |
| `commonAllBoxStatuses`, `adminAuditAllFamilies`, `zoneFilterAll` | All box statuses, audit families, or locations. |
| `commonBoxInventory`, `auditObjectBoxInventoryInitialization` | Inventory workspace versus a specific audit object type. |
| `account`, `auditAccountStatus`, `auditObjectAccount` | Account navigation/label, audit status change detail, and audit object type. |
| `boxes`, `auditFamilyBoxes` | Box workspace/count/entity label versus audit family. |
| `commonSpecies`, `auditObjectSpecies`, `speciesCreateRankSpecies` | Species field/label, audit object type, and taxonomic rank; JA fallback for the rank. |
| `ephyraeCountLabel`, `ephyraeFull`, `auditMetaEphyrae`, `shareEphyrae` | JA differs for count versus generic labels; audit and sharing are separate contexts, with JA fallback in sharing. |
| `organizationChoiceOpen`, `openBox` | Open an institution workspace versus open a box. |
| `organizationMenuTitle`, `profileActiveOrganization` | JA fallback and unresolved institution wording. |
| `phoneLocations`, `adminLabLocationsTitle` | JA fallback. |
| `polypCountLabel`, `polyps`, `auditMetaPolyps`, `sharePolyps` | JA differs for count versus generic labels; audit and sharing are separate contexts, with JA fallback in sharing. |
| `reloadAction`, `speciesEditReload` | JA fallback; reload for a species-edit conflict is independent of request retry. |
| `adminAuditEmpty`, `profileActionsEmpty` | No institution actions versus no actions by the current account. |
| `auditActionTransfer`, `auditSummaryTransferPrepared` | Audit action type versus event summary; JA fallback. |
| `auditFamilyExports`, `exports` | Audit family versus workspace. |
| `auditMetaAccessActive`, `shareStateActive` | Audit metadata versus share lifecycle; JA fallback. |
| `auditMetaCode`, `speciesDetailCode` | Generic audit field versus retained species code field; JA fallback. |
| `auditMetaDate`, `historyDate`, `dnaDateLabel`, `donationDate`, `commonMeasurementDate` | Generic audit date, record history date, DNA date, donation date, and manual measurement inputs; JA fallback for DNA and donation. |
| `auditMetaFilters`, `overviewFilters` | Stored audit metadata versus interactive filter controls. |
| `auditMetaName`, `taxonomyNameByLanguage` | Generic name versus taxonomy localized name; JA differs. |
| `auditMetaNote`, `moveDialogNote` | General audit metadata versus a movement note input. |
| `auditMetaOrganization`, `auditObjectOrganization` | Audit relationship field versus audit object type; JA fallback. |
| `commonStrain`, `auditObjectStrain` | Strain field/selector versus audit object type. |
| `auditMetaStrobilae`, `shareStrobilae` | Audit metadata versus a shared field; JA fallback. |
| `auditMetaType`, `donationType` | Generic audit metadata versus donation type; JA fallback. |
| `auditObjectProbe`, `probeLegendProbe` | Audit object type versus chart legend; JA fallback. |
| `auditSummaryBoxCreated`, `createBoxSuccess` | Recorded audit event versus live creation feedback. |
| `auditValueActive`, `boxLifecycleStatusActive`, `profileDefaultOrganization` | Generic audit value, box lifecycle state, and profile institution badge. |
| `auditValueInactive`, `boxLifecycleStatusInactive` | Generic audit value versus box lifecycle state. |
| `auditValueNo`, `creationContinueNo` | Boolean audit value versus workflow answer; JA fallback. |
| `auditValueYes`, `creationContinueYes` | Boolean audit value versus workflow answer; JA fallback. |
| `createBoxNew`, `createBoxTitle` | JA differs between the new-box label and the creation heading. |
| `boxRecordsTrend`, `chartTitle` | JA differs between the records trend label and the chart title. |
| `commonCurrentLocation`, `adminTransferCurrentZone` | Live move confirmation versus copy held for the transfer-screen decision. |
| `confirmDetailTargetLocation`, `moveDialogNewZone` | Confirmation value versus move form input; JA differs. |
| `zoneMovementNext`, `shareNext` | Different paginated views; JA fallback. |
| `zoneMovementPrevious`, `sharePrevious` | Different paginated views; JA fallback. |
| `dnaSave`, `adminSaveZone`, `speciesEditSubmit` | Separate edit flows with JA fallback for DNA and species. |
| `donationTypeDon`, `speciesStrainOriginDonation` | Exchange type versus retained provenance category. |
| `adminEnvironmentProbePanel`, `zoneAddProbeTitle` | Both retained for the deferred probe phase; panel and form-title decisions are pending. |
| `adminEnvironmentProbesCount`, `zoneProbesTitle` | Deferred linked-probe count label versus the current list heading. |
| `adminLabActiveBoxes`, `speciesStrainActiveBoxes` | Counts per location versus per strain/species. |
| `adminZoneProbes`, `probes` | Deferred zone configuration versus the live probes label. |
| `adminPrintLabelsSearchPlaceholder`, `adminTransferBoxSearchPlaceholder` | Label printing versus legacy transfer search held for the transfer-screen decision. |
| `zoneSalinityNotes`, `movementNotes` | Salinity measurement comment versus box movement comment. |
| `speciesStrainAddBox`, `subcultureAddChild` | Retained strain-panel action versus transplant child action; JA fallback. |
| `subcultureAction`, `subcultureTitle` | Action versus dialog title; JA differs. |
| `speciesDetailStrains`, `taxonomyStrains` | Institutional species detail versus taxonomy; JA fallback. |
| `speciesEditHistoricalNameCollision`, `speciesEditNameExists` | Historical linkage conflict versus an ordinary institution name conflict; keep independent until their wording is reviewed together. |

For 11 other groups, a dead-key removal rather than a merge eliminated the duplicate: `csvPage`, `speciesCodeChangeAfter`, `speciesCodeChangeBefore`, `adminZoneCapacity`, `csvFieldNotes`, `shareSource`, `adminZoneTypeIncubator`, `shareSave`, `csvBlank`, `adminEnvironmentZonesCount`, and `shareWorkspace`. These remain recorded as `removed`, not aliases.

## Dead keys

367 source-unreferenced keys were removed from both the runtime catalog and the status sidecars. The complete exact list is the set of `removed` rows in the mapping. Counts by section:

| Section | Removed | Previous retention |
| --- | ---: | --- |
| `box-history`, `box-sheet` | 7 | Superseded movement notices, history year, and zone salinity pill kept for deletion review. |
| `csv-imports` | 131 | PR2 removed the Measurement CSV frontend consumer; reviews were held for dedicated cleanup. |
| `donations` | 4 | B44/B45 removed the refresh button, notice, and free-text fields replaced by scoped pickers. |
| `lab-configuration` | 7 | Old Administration environment/zone UI superseded; deferred probe labels are separate. |
| `labels-qr` | 2 | Removed download and selection-count copy held for this batch. |
| `locations-thermal`, `probes` | 37 | Retired dialogs, controls and notes superseded by the current location chart and monitoring. |
| `sharing` | 90 | PR2 removed the personal sharing frontend consumer; reviews were held for dedicated cleanup. |
| `species-codes`, `strain-management`, `taxonomy` | 88 | Retired standalone species/strain or code-change tools; only the entries held for dedicated cleanup. |
| `transfers` | 1 | Superseded standalone label, not copy for the deferred transfer screen. |

90 dead keys are still in the catalog. The exact keys and reasons live in the [usage exceptions](../../frontend/scripts/i18n-usage.mjs), [PR2 holds](../../frontend/scripts/pr2-retained-copy.mjs), and [Species holds](../../frontend/scripts/species-strains-retained-copy.mjs).

| Kept | Reason |
| --- | --- |
| 38 transfer keys, including `adminTransferText` | Legacy Administration transfer copy stays together pending the transfer-screen decision. |
| 3 permission keys: `manualTemperatureForbidden`, `csvErrorPermission`, `speciesCodeChangeForbidden` | Separate permission-copy review. |
| 12 Administration probe keys | Deferred probe phase. |
| 33 Species keys | Historical-reference copy, strain/location provenance, WoRMS rank guidance, and initial-record explanations have separate preservation instructions. |
| `adminZoneTypeCabinet` | Exact Emplacement / Rack product wording is protected. |
| `auditSummaryAlertResolved` | B03/B06 explicitly kept the legacy audit summary. |
| `temperatureAverage`, `temperatureControl` | Existing decision explicitly retains the validated EN/JA values, with no removal-batch expiry stated. |

## Counts

| Language | Explicit keys before | Explicit keys after | Validated before → after | AI before → after | Missing before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| FR | 1,710 | 1,283 | PR review | PR review | 0 → 0 |
| EN | 1,710 | 1,283 | 833 → 760 | 877 → 523 | 0 → 0 |
| JA | 939 | 843 | 853 → 780 | 86 → 63 | 771 → 440 |

There are 1,283 runtime keys in each language. The 440 absent JA values still fall back to EN.

## Checks and reproducibility

- `check-i18n-sections --delta` rejects unexplained validated deletions and any retirement that leaves the old key in the catalog. A merge must target `common.ts` and preserve the old rendered strings and exact approval evidence. A dead retirement must match its key, values, and review-record fingerprint.
- The usage checker scans retired keys as well as current keys and fails on stale source references and unused exceptions. Copy lint treats missing JA as a warning only for a verified unchanged merge; a genuinely new missing translation still fails.
- Reproduce the output comparison from `frontend/`: `npm run check:i18n-render-parity -- dc1a47710d95b808a3fbe6e3fde0249b5a636a3d`. It loads the baseline and current production translators, checks the complete runtime key sets, and compares 4,029 FR/EN/JA outputs byte for byte, following aliases. It excludes only the 367 fingerprinted dead keys and checks for remaining source references.
- Local checks passed: `npm run i18n:generate-index` (no generated diff), `npm run test:i18n` (243), `npm run test:all` (45 Vitest plus 2,822 Node tests), `npm run typecheck`, `npm run build`, the usage/delta/copy checks, and render parity. Copy lint reports four unchanged JA fallback warnings for the new common keys.

**Not verified:** Manual browser walkthroughs, live Sheet import, or backend behavior. No backend locale files or Sheet scripts changed. The proof checks catalog rendering and statically detected source references; it is not a browser run. See the draft PR for CI on the review head.

**To confirm:** Independent review should confirm the shared contexts and that the 90 holds reflect the remaining product decisions. If a held feature returns, resolve its wording in that feature's own review.
