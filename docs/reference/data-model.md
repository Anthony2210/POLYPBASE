# Data model and traceability

## Concrete project models

This is an inventory of the Django code, not the deployed schema. It excludes abstract models, automatically generated join tables, and `auth.User` (provided by Django). The migrations remain authoritative for constraints and their order.

| Application | Models |
|---|---|
| `accounts` | `AccountInvitation`, `AccountSession`, `AccountSessionInventory`, `AuthenticationThrottle`, `OrganizationMembership`, `UserPreference`, `UserProfilePhoto` |
| `audit` | `Alert`, `AuditJournalProjection`, `AuditLog` |
| `cultures` | `AutomaticBoxCreationRequest`, `Box`, `BoxCodeNamespace`, `BoxDnaValidation`, `BoxDonationProposal`, `BoxDonationTransitionReceipt`, `BoxGlobalIdentity`, `BoxHistoryEventIdentity`, `BoxHistoryRevision`, `BoxHistoryStream`, `BoxInventoryInitialization`, `BoxLabelPrintJob`, `BoxLabelPrintState`, `BoxLineage`, `BoxLocalIdAlias`, `BoxLocation`, `BoxMovement`, `BoxOwnershipEpisode`, `BoxPlannedWeekdayChange`, `BoxTransfer`, `BoxTransferImport`, `GlobalBoxIdentity`, `HistoricalBoxMovement`, `IdentificationTag`, `LocationBlock`, `PortableLineageEdge`, `PortableLineageNode`, `ReconstructedBoxMovement`, `ReconstructedMovementImport`, `SubcultureAllocation`, `SubcultureEvent`, `ThermalZone`, `TransferEnvelope`, `TransferItem` |
| `exports` | `DataExport`, `ExcelImport`, `ExcelImportRow` |
| `measurements` | `BiologicalMeasurement`, `DailyTemperature`, `HistoricalTemperatureEvidence`, `HistoricalTemperatureImportReceipt`, `HistoricalTemperatureReading`, `MeasurementImportReceipt`, `Observation`, `Probe`, `ProbeLocationAssignment`, `ProbeTemperatureBucket`, `SalinityMeasurement`, `TemperatureMeasurement`, `ThermalAnomaly` |
| `organizations` | `Organization`, `PartnerInstitution`, `SharingAgreement` |
| `sharing` | `BoxReaderShare`, `BoxReaderShareCapture` |
| `taxonomy` | `BiologicalProvenance`, `GlobalStrainIdentity`, `InstitutionSpecies`, `InstitutionSpeciesPreviousName`, `InstitutionStrainCreationRequest`, `LocalStrainIdentity`, `LocalStrainNumberCounter`, `OrganizationProvenanceCode`, `OrganizationSpeciesCode`, `Origin`, `Species`, `SpeciesCodeChangeRequest`, `SpeciesTranslation`, `Strain`, `StrainTranslation`, `Taxon` |

## Reading relationships and constraints

| Conceptual data model area | Django mapping and limits |
|---|---|
| Core domain | `Strain` → `Box` → `BiologicalMeasurement`. The canonical weekly slot does not erase duplicate evidence. `BoxLineage` and `SubcultureAllocation` are neither transfers nor records. See [boxes](boxes-lifecycle.md) and [measurements](measurements-temperatures-probes.md). |
| Environment | `ThermalZone`, `Probe`, `ProbeLocationAssignment`, `TemperatureMeasurement`, `ProbeTemperatureBucket`, `DailyTemperature`, and `SalinityMeasurement` distinguish setpoints, readings, and aggregates. `Organization` holds the institution's two temperature deviation thresholds ([levels](measurements-temperatures-probes.md#institution-temperature-deviation-levels-product-decision-december-14-2026)). `LocationBlock` is an explicitly selected, institution-scoped grouping with case-insensitive per-institution name uniqueness; `ThermalZone.block` is optional and uses `SET_NULL`, so deleting a block never deletes locations. PostgreSQL triggers enforce that linked blocks and locations belong to the same institution even for direct SQL writes. Block assignments are not inferred from location names. `BoxLocation` stores a period; `BoxMovement` stores an event. |
| Reconstructed movements | `ReconstructedBoxMovement` snapshots the historical temperature projection at observation-interval precision, not movement-date precision. It protects the source reading and zone references, snapshots any proven period IDs, keeps every projected status, and starts at revision 1. `ReconstructedMovementImport` is the one-per-institution receipt, not a row-per-revision ledger. Neither changes `BoxMovement` or `HistoricalBoxMovement`. See [storage and import](annexes/historical-movements.md#stored-historical-temperature-transitions). |
| Account security | `AccountSession` stores coarse display metadata for a live session; `AccountSessionInventory` records whether that user's pre-metadata live sessions have been imported once. Neither stores an IP address, user-agent string, or authentication credential. The inventory migration is additive and supports gradual rollout with older workers. |
| Administration | `OrganizationMembership` stores roles; `AuditLog` records tracked changes. `AuditJournalProjection` stores one append-only, privacy-filtered catalogue projection per journaled audit row; it is filled lazily inside an authorized institution scope, snapshots resolved location names without adding a `ThermalZone` relation, and is not a rewrite of `AuditLog`. Its additive migration has no data backfill. External sharing, donation proposals, and portable ownership have separate models and permissions. See [permissions](organizations-permissions-sharing.md), [audit journals](audit-journal-api.md), and [transfers](imports-exports-transfers.md). |
| Extensions | `InstitutionSpecies`, strain identities, DNA evidence, Local ID aliases, history, and receipts document separate contracts, not an implicit migration of old data. See [taxonomy](taxonomy-species.md), [history](history-revisions.md), and [imports](imports-exports-transfers.md). |

The [original conceptual data models](../sources/mcd/) remain design sources. The [PR3 Django diagrams](../archive/sources-fusion/mcd/schema_bdd.md) and the [conceptual data model → Django mapping](../archive/sources-fusion/tracabilite_mcd.md) are dated references. Diagram cardinalities do not establish authorization, composite or conditional constraints, or the state of an environment.
