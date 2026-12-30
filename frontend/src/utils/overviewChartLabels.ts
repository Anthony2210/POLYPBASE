import type { Language, Translator } from '../i18n';
import type { TrendLabels } from '../components/BiologicalTrendChart';

/** Labels of the Overview box charts, shared with the family cards. */
export function overviewChartLabels(
  t: Translator,
  language: Language,
  empty: string,
): TrendLabels {
  return {
    chartTitle: t('overviewChartTitle'),
    empty,
    ephyrae: t('ephyraeCountLabel'),
    estimated: t('measurementEstimation'),
    location: language === 'fr' ? 'Emplacement' : 'Location',
    missingReading: t('chartMissingReading'),
    locationChange: t('locationPeriodChange'),
    locationChangeNote: t('locationPeriodChangeNote'),
    movement: t('movementEvent'),
    movements: t('movementLegend'),
    movementAtBoundaryNote: t('movementAtPeriodBoundaryNote'),
    polyps: t('polypCountLabel'),
    salinity: 'PSU',
    temperature: t('temperature'),
    dailyTemperature: t('temperature'),
    temperatureLocale: language,
    temperatureSincePreviousRecord: t('temperatureSincePreviousRecord'),
    temperatureMultipleSources: t('temperatureMultipleSources'),
    temperatureCombinedSources: t('temperatureCombinedSources'),
    temperatureHistoricalSource: t('temperatureHistoricalSource'),
    historicalTemperature: t('temperature'),
    historicalWeek: t('historicalTemperatureWeek'),
    historicalPeriod: t('historicalTemperaturePeriod'),
    sourceLocation: t('recordedOriginalLocation'),
    temperatureOutsideScale: t('temperatureOutsideScale'),
    polypsCount: t('subcultureAvailablePolyps'),
    ephyraeCount: t('chartEphyraeCount'),
    movementOn: t('chartMovementOn'),
    subcultureOn: t('chartSubcultureOn'),
    subcultureRange: t('chartSubcultureRange'),
    subcultureDaughter: t('chartSubcultureDaughter'),
    subcultureDaughterUnknown: t('chartSubcultureDaughterUnknown'),
    subcultureFromParent: t('auditInlineSubculture'),
    deactivationOn: t('chartDeactivationOn'),
    reactivationOn: t('chartReactivationOn'),
    historicalMovement: t('historyHistoricalMovement'),
    unknownCount: t('familyCountUnknown'),
  };
}
