// Explicit retention decisions, not source-use evidence.
// No wildcard exemptions: the usage checker still rejects stale or unknown keys.
export const retainedSpeciesCopy = Object.freeze({
  speciesDetailStrainsAndBoxes:
    'Species page identity (2026-12-09): retain the reviewed section heading after removing it from the shared page.',
  speciesStrainAcquisitionVia:
    'Species page identity (2026-12-09): retain the reviewed phrase after replacing it with a labelled acquisition value.',
  ...Object.fromEntries(
    [
      'speciesCatalogHistorical',
      'speciesDetailActionsUnavailable',
      'speciesDetailCode',
      'speciesDetailHistoricalLabel',
      'speciesDetailHistoricalNote',
      'speciesDetailNoCode',
      'speciesDetailNoWorms',
      'speciesDetailUpdated',
    ].map((key) => [
      key,
      'Species integration (2026-11-17): retain the original institutional detail and historical-reference copy. The final single-Species presentation omits storage categories, redundant headings and success notices; historical routing and server prerequisite handling remain. No implicit copy-deletion decision.',
    ]),
  ),
  ...Object.fromEntries(
    [
      'speciesStrainAddBox',
      'speciesStrainBoxColumn',
      'speciesStrainCodePrefix',
      'speciesStrainCreated',
      'speciesStrainLocationHint',
      'speciesStrainLocationName',
      'speciesStrainLocationNew',
      'speciesStrainNoLocations',
      'speciesStrainNoMeasurement',
      'speciesStrainNumberAutomatic',
      'speciesStrainOriginDonation',
      'speciesStrainOriginFieldCollection',
      'speciesStrainOriginType',
      'speciesStrainUseLocation',
    ].map((key) => [
      key,
      'Species integration (2026-11-17): preserve source strain/location labels omitted by the final country-based dialog and compact strain/box presentation. Country linking, recorded acquisition metadata and server allocation remain implemented; retained wording is not evidence of an available control.',
    ]),
  ),
  ...Object.fromEntries(
    ['speciesCreateAboveSpeciesRank', 'speciesSearchOtherRanks'].map((key) => [
      key,
      'Species integration (2026-11-17): retain the original WoRMS rank explanations while the final search filters unusable ranks instead of displaying them. Do not drop the source copy or weaken species-level reference validation.',
    ]),
  ),
  ...Object.fromEntries(
    [
      'strainCountryAlreadyCoded',
      'strainCountryCodeInvalid',
      'strainCountryCodeLabel',
      'strainCountryCodeRecorded',
      'strainCountryCodeTaken',
      'strainCountryLinkCancel',
      'strainCountryLinkOffer',
      'strainCountryLinked',
      'strainCountryLocationConflict',
      'strainCountryNameTaken',
    ].map((key) => [
      key,
      'Provenance locations replaced the country-to-code workflow. Preserve these catalog entries and their review history until a reviewed removal batch.',
    ]),
  ),
  createBoxInitialPolypsHint:
    'Species integration (2026-11-17): retain the source initial-record explanation, omitted from the compact form. Initial counts remain required, include real zero and preserve explicit server provenance; no new visible hint is introduced.',
});
