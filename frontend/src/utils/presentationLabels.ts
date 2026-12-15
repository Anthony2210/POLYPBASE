import { selectPluralForm, type Translator } from '../i18n';

function fillCount(template: string, count: number) {
  return template.replace('{count}', String(count));
}

export function getBoxInsightsLabels(t: Translator) {
  return {
    chartEmpty: t('chartEmpty'),
    chartTitle: t('chartTitle'),
    children: t('children'),
    close: t('close'),
    ephyraeFull: t('ephyraeCountLabel'),
    events: t('events'),
    historyButton: t('historyButton'),
    allYears: t('commonAllYears'),
    historyVisibleCount: (visible: number, total: number) =>
      t('historyVisibleCount')
        .replace('{visible}', String(visible))
        .replace('{total}', String(total)),
    historyYearFilter: t('historyYearFilter'),
    historyEnteredBy: t('historyEnteredBy'),
    historyHideComment: t('historyHideComment'),
    recordObservation: t('observation'),
    historyReadComment: t('historyReadComment'),
    historyShowMore: t('historyShowMore'),
    recordDate: t('commonDate'),
    lineageEmptyGraph: t('lineageEmptyGraph'),
    lineageLoading: t('lineageLoading'),
    retryLineage: t('reloadAction'),
    lineageTab: t('analysisTabLineage'),
    measurementHistory: t('measurementHistory'),
    measurementsTab: t('analysisTabMeasurements'),
    missingReading: t('chartMissingReading'),
    missingReadingRange: t('chartMissingReading'),
    movementEvent: t('movementEvent'),
    movedTo: t('movedTo'),
    movementHistoryTitle: t('movementHistoryTitle'),
    movementsTab: t('analysisTabMovements'),
    noComment: t('noComment'),
    noMeasurementHistory: t('noMeasurementHistory'),
    noMovementHistory: t('noMovementHistory'),
    oneMonth: t('oneMonth'),
    oneYear: t('oneYear'),
    parents: t('parents'),
    polyps: t('polypCountLabel'),
    salinityFull: t('salinityFull'),
    sixMonths: t('sixMonths'),
    subcultureEvent: t('subcultureEvent'),
    temperature: t('temperature'),
    temperatureNoData: t('temperatureNoData'),
    threeMonths: t('threeMonths'),
  };
}

export function getProfileLabels(t: Translator) {
  return {
    account: t('account'),
    logoutAction: t('logoutAction'),
    logoutError: t('logoutError'),
    profileEmail: t('profileEmail'),
    profileLanguage: t('profileLanguage'),
    profileMemberships: t('profileMemberships'),
    profileNoEmail: t('profileNoEmail'),
    profileNoMembership: t('profileNoMembership'),
    profileAllOrganizationsAccess: t('profileAllOrganizationsAccess'),
    profilePreferences: t('profilePreferences'),
    workingInstitution: t('commonWorkingInstitution'),
    profileDefaultOrganization: t('profileDefaultOrganization'),
    profileFullAccess: t('profileFullAccess'),
    roleResponsable: t('roleResponsable'),
    roleDescAdmin: t('roleDescAdmin'),
    roleDescTechnician: t('roleDescTechnician'),
    roleDescViewer: t('roleDescViewer'),
    saving: t('saving'),
  };
}

export function getLabelPrintConfirmationCopy(t: Translator) {
  return {
    question: t('qrLabelPrintConfirmationQuestion'),
    listTitle: t('qrLabelPrintConfirmationListTitle'),
    confirmAll: t('creationContinueYes'),
    confirmExceptions: t('qrLabelPrintConfirmationExcept'),
    no: t('creationContinueNo'),
    search: t('qrLabelPrintConfirmationSearch'),
    confirmSelected: t('qrLabelPrintConfirmationConfirmSelected'),
    noMatches: t('qrLabelPrintConfirmationNoMatches'),
    saveError: t('qrLabelPrintConfirmationError'),
  };
}

export function getLabelsViewLabels(t: Translator) {
  const { language } = t;
  return {
    allZones: t('zoneFilterAll'),
    noZone: t('noZone'),
    qrLabelAddResults: (count: number) =>
      selectPluralForm(language, count, {
        one: fillCount(t('qrLabelAddResultsSingular'), count),
        other: fillCount(t('qrLabelAddResults'), count),
      }),
    qrLabelAddResultsCompact: (count: number) =>
      t('qrLabelAddResultsCompact').replace('{count}', String(count)),
    qrLabelAllUpToDate: t('qrLabelAllUpToDate'),
    qrLabelClearSelection: t('qrLabelClearSelection'),
    qrLabelCollapseAll: t('qrLabelCollapseAll'),
    qrLabelExpandAll: t('qrLabelExpandAll'),
    qrLabelPreparing: t('qrLabelPreparing'),
    qrLabelPopupBlocked: t('qrLabelPopupBlocked'),
    qrLabelQrUnavailable: t('qrLabelQrUnavailable'),
    qrLabelResourceUnavailable: t('qrLabelResourceUnavailable'),
    qrLabelImagePreparationFailed: t('qrLabelImagePreparationFailed'),
    qrLabelPreparationFailed: t('qrLabelPreparationFailed'),
    qrLabelStrainNameTooLong: t('qrLabelStrainNameTooLong'),
    qrLabelStrainNameTooLongBatch: t('qrLabelStrainNameTooLongBatch'),
    retryLabels: t('commonTryAgain'),
    qrLabelNoEligibleBoxes: t('qrLabelNoEligibleBoxes'),
    qrLabelNoMatches: t('qrLabelNoMatches'),
    qrLabelNoResultsToAdd: t('qrLabelNoResultsToAdd'),
    qrLabelToPrintFilter: (count: number) =>
      t('qrLabelToPrintFilter').replace('{count}', String(count)),
    qrLabelReasonCodeChanged: t('qrLabelReasonCodeChanged'),
    qrLabelReasonNeverPrinted: t('qrLabelReasonNeverPrinted'),
    qrLabelReasonSpeciesChanged: t('qrLabelReasonSpeciesChanged'),
    qrLabelReasonStrainNameChanged: t('qrLabelReasonStrainNameChanged'),
    labelPrintConfirmation: () => getLabelPrintConfirmationCopy(t),
    qrLabelPrintCount: (count: number) =>
      t('qrLabelPrintCount').replace('{count}', String(count)),
    qrLabelSearchTitle: t('qrLabelSearchTitle'),
    qrLabelSelected: (count: number) =>
      selectPluralForm(language, count, {
        one: t('qrLabelSelectedSingular'),
        other: t('qrLabelSelectedPlural'),
      }),
    pageTitle: t('labels'),
    qrLabelSearchPlaceholder: t('adminPrintLabelsSearchPlaceholder'),
    qrLabelSpeciesCount: (count: number) =>
      selectPluralForm(language, count, {
        one: fillCount(t('qrLabelSpeciesCountSingular'), count),
        other: fillCount(t('qrLabelSpeciesCount'), count),
      }),
    qrLabelSpeciesGroups: t('qrLabelSpeciesGroups'),
    qrLabelSpeciesSelected: (count: number) =>
      selectPluralForm(language, count, {
        one: fillCount(t('qrLabelSpeciesSelectedSingular'), count),
        other: fillCount(t('qrLabelSpeciesSelected'), count),
      }),
    qrLabelSpeciesSelectedCompact: (count: number) =>
      t('qrLabelSpeciesSelectedCompact').replace('{count}', String(count)),
    qrLabelSelectSpecies: (count: number, species: string) =>
      t('qrLabelSelectSpecies')
        .replace('{count}', String(count))
        .replace('{species}', species),
    qrLabelDeselectSpecies: (count: number, species: string) =>
      t('qrLabelDeselectSpecies')
        .replace('{count}', String(count))
        .replace('{species}', species),
    selectBox: t('boxInventoryBatchSelectBox'),
    zoneLabel: t('zoneLabel'),
  };
}
