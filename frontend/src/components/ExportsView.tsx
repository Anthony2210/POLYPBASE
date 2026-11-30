import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {
  apiDownload,
  apiGet,
  getOrganizationResourceSignal,
} from '../api/client';
import type { BoxDetail, ExportOptions } from '../types';
import {
  createTranslator,
  getLanguageLocale,
  selectLocalCopy,
  translations,
  type Language,
} from '../i18n';
import {
  addChartMonths,
  buildChartWindow,
  getLatestChartWindowOffset,
  parseChartDate,
  toChartDateString,
} from '../utils/chartWindow';
import { useTemperatureHistory } from '../hooks/useTemperatureHistory';
import { useHistoricalTemperatures } from '../hooks/useHistoricalTemperatures';
import { weeklyTrendTemperatures } from '../utils/historicalTemperature';
import BiologicalTrendChart from './BiologicalTrendChart';
import TemperatureHistoryStatus from './TemperatureHistoryStatus';
import HistoricalTemperatureStatus from './HistoricalTemperatureStatus';
import { useBoxHistory } from '../hooks/useBoxHistory';
import { projectBoxHistory } from '../utils/boxHistory';
import BoxHistoryStatus from './BoxHistoryStatus';
import PageLoader from './PageLoader';
import PolypbaseIcon from './PolypbaseIcon';

type FilterKey = 'species' | 'strains' | 'boxes' | 'zones';

type ExportFilters = Record<FilterKey, number[]> & {
  dateFrom: string;
  dateTo: string;
  includeOtherZones: boolean;
};

type FilterOption = {
  id: number;
  label: string;
  detail?: string;
};

type PreviewBoxOption = {
  id: number;
  label: string;
  detail: string;
  latestMeasurementOn: string | null;
  zone: string | null;
};

type BoxTrendPreview = Pick<
  BoxDetail,
  'id' | 'biological_measurements' | 'locations' | 'movements'
>;

type ExportEligibility = {
  box_ids: number[];
  latest_measurement_on_by_box: Record<string, string>;
  measurement_count: number;
};

type EligibilityRequestState = {
  key: string;
  options: ExportOptions;
  contextSignal: AbortSignal;
  data: ExportEligibility | null;
  error: string | null;
};

type DownloadFeedback = {
  query: string;
  message?: string;
  error?: string;
};

const PREVIEW_PICKER_PAGE_SIZE = 16;
const EMPTY_TREND_CACHE: Record<string, BoxTrendPreview> = {};

const emptyFilters: ExportFilters = {
  species: [],
  strains: [],
  boxes: [],
  zones: [],
  dateFrom: '',
  dateTo: '',
  includeOtherZones: false,
};

const copy = {
  fr: {
    all: 'Toutes',
    filtersTitle: 'Filtres',
    periodTitle: 'P\u00e9riode',
    selectedMeasurementsTitle: 'Analyse des relev\u00e9s',
    allHistory: "Tout l'historique",
    boxes: 'Boîtes',
    boxesFound: 'boîtes',
    boxPreviewHelp: 'Lecture détaillée d’une boîte sur la période d’export.',
    clear: 'Effacer',
    dateFrom: 'Date de début',
    dateRangeSeparator: 'au',
    dateTo: 'Date de fin',
    download: 'Télécharger le CSV',
    downloading: 'Préparation...',
    empty: 'Aucune valeur disponible',
    error: 'Impossible de générer le fichier.',
    format: 'CSV hebdomadaire',
    formatHelp: 'Polypes, éphyrules et température pour chaque boîte.',
    invalidPeriod: 'La date de fin doit être postérieure à la date de début.',
    eligibilityError:
      'Impossible de vérifier les relevés correspondant aux filtres.',
    noBoxes: 'Aucune boîte ne correspond à ces filtres.',
    noLocation: 'Sans emplacement',
    noPreviewBox: 'Aucune boîte trouvée',
    optionCount: 'valeurs',
    previewEmpty: 'Aucun relevé à afficher pour cette boîte et cette période.',
    previewEmptyHint: 'Modifiez la période ou consultez une autre boîte.',
    previewEmptyTitle: 'Aucun relevé sur cette période',
    previewError: 'Impossible de charger les relevés de cette boîte.',
    previewLoading: 'Chargement des relevés...',
    previewMeasurements: 'Relevés',
    previewPagination: 'Pages des boîtes',
    previewPaginationNext: 'Page suivante',
    previewPaginationPage: 'Page',
    previewPaginationPrevious: 'Page précédente',
    previewPeriod: 'Période analysée',
    previewReading: 'Relevé consulté',
    previewTitle: 'Évolution des relevés',
    previewZone: 'Emplacement actuel',
    previousBox: 'Boîte précédente',
    nextBox: 'Boîte suivante',
    reset: 'Tout réinitialiser',
    searchBoxes: 'Rechercher une boîte',
    searchBoxesPlaceholder: 'Code global, local, espèce ou souche',
    searchPreviewBoxPlaceholder: 'Code, espèce, souche ou emplacement',
    searchSpecies: 'Rechercher une espèce',
    searchSpeciesPlaceholder: 'Nom scientifique ou commun',
    searchStrains: 'Rechercher une souche',
    searchStrainsPlaceholder: 'Code souche ou espèce',
    selected: 'sélection',
    selectPreviewBox: 'Boîte analysée',
    selectPreviewBoxPlaceholder: 'Choisir une boîte',
    species: 'Espèces',
    speciesFound: 'espèces',
    strains: 'Souches',
    temperature: 'Température',
    success: 'Fichier téléchargé',
    zones: 'Emplacements thermiques',
    zoneScopeLabel:
      'Inclure aussi les relevés réalisés dans d’autres emplacements',
    zoneScopeHelp:
      'Sinon, seuls les relevés réalisés dans les emplacements sélectionnés sont conservés.',
  },
  en: {
    all: 'All',
    filtersTitle: 'Filters',
    periodTitle: 'Period',
    selectedMeasurementsTitle: 'Measurement review',
    allHistory: 'Full history',
    boxes: 'Boxes',
    boxesFound: 'boxes',
    boxPreviewHelp: 'Detailed review of one box over the export period.',
    clear: 'Clear',
    dateFrom: 'Start date',
    dateRangeSeparator: 'to',
    dateTo: 'End date',
    download: 'Download CSV',
    downloading: 'Preparing...',
    empty: 'No value available',
    error: 'The file could not be generated.',
    format: 'Weekly CSV',
    formatHelp: 'Polyps, ephyrae and temperature for each box.',
    invalidPeriod: 'The end date must be after the start date.',
    eligibilityError: 'Unable to check measurements matching the filters.',
    noBoxes: 'No box matches these filters.',
    noLocation: 'No location',
    noPreviewBox: 'No box found',
    optionCount: 'values',
    previewEmpty: 'No measurement to show for this box and period.',
    previewEmptyHint: 'Change the period or review another box.',
    previewEmptyTitle: 'No measurement in this period',
    previewError: 'Unable to load this box’s measurements.',
    previewLoading: 'Loading measurements...',
    previewMeasurements: 'Measurements',
    previewPagination: 'Box pages',
    previewPaginationNext: 'Next page',
    previewPaginationPage: 'Page',
    previewPaginationPrevious: 'Previous page',
    previewPeriod: 'Analysed period',
    previewReading: 'Reviewed measurement',
    previewTitle: 'Measurement trends',
    previewZone: 'Current location',
    previousBox: 'Previous box',
    nextBox: 'Next box',
    reset: 'Reset all',
    searchBoxes: 'Search for a box',
    searchBoxesPlaceholder: 'Global code, local code, species or strain',
    searchPreviewBoxPlaceholder: 'Code, species, strain or location',
    searchSpecies: 'Search for a species',
    searchSpeciesPlaceholder: 'Scientific or common name',
    searchStrains: 'Search for a strain',
    searchStrainsPlaceholder: 'Strain code or species',
    selected: 'selected',
    selectPreviewBox: 'Analysed box',
    selectPreviewBoxPlaceholder: 'Choose a box',
    species: 'Species',
    speciesFound: 'species',
    strains: 'Strains',
    temperature: 'Temperature',
    success: 'File downloaded',
    zones: 'Thermal zones',
    zoneScopeLabel: 'Also include measurements recorded in other locations',
    zoneScopeHelp:
      'Otherwise, only measurements recorded in the selected locations are kept.',
  },
  ja: {
    all: 'すべて',
    filtersTitle: 'フィルター',
    periodTitle: '期間',
    selectedMeasurementsTitle: '測定記録の確認',
    allHistory: '全履歴',
    boxes: '容器',
    boxesFound: '容器',
    boxPreviewHelp:
      'エクスポート対象期間における、1つの容器の記録を詳しく確認できます。',
    clear: 'クリア',
    dateFrom: '開始日',
    dateRangeSeparator: '～',
    dateTo: '終了日',
    download: 'CSVをダウンロード',
    downloading: '準備中…',
    empty: '利用できる値がありません',
    error: 'ファイルを生成できませんでした。',
    format: '週次CSV',
    formatHelp: '各容器のポリプ数、エフィラ数、水温。',
    invalidPeriod: '終了日は開始日より後の日付にしてください。',
    eligibilityError: 'フィルターに該当する測定記録を確認できません。',
    noBoxes: 'これらのフィルターに該当する容器はありません。',
    noLocation: '場所未設定',
    noPreviewBox: '容器が見つかりません',
    optionCount: '値',
    previewEmpty: 'この容器の指定期間には、表示できる測定記録がありません。',
    previewEmptyHint: '期間を変更するか、別の容器を確認してください。',
    previewEmptyTitle: 'この期間の測定記録はありません',
    previewError: 'この容器の測定記録を読み込めませんでした。',
    previewLoading: '測定記録を読み込み中…',
    previewMeasurements: '測定記録',
    previewPagination: '容器一覧のページ',
    previewPaginationNext: '次のページ',
    previewPaginationPage: 'ページ',
    previewPaginationPrevious: '前のページ',
    previewPeriod: '分析期間',
    previewReading: '閲覧中の測定記録',
    previewTitle: '測定値の推移',
    previewZone: '現在の設置場所',
    previousBox: '前の容器',
    nextBox: '次の容器',
    reset: 'すべてリセット',
    searchBoxes: '容器を検索',
    searchBoxesPlaceholder: 'グローバルコード、ローカルコード、種、または系統',
    searchPreviewBoxPlaceholder: 'コード、種、系統、または設置場所',
    searchSpecies: '種を検索',
    searchSpeciesPlaceholder: '学名または一般名',
    searchStrains: '系統を検索',
    searchStrainsPlaceholder: '系統コードまたは種',
    selected: '選択中',
    selectPreviewBox: '分析対象の容器',
    selectPreviewBoxPlaceholder: '容器を選択',
    species: '種',
    speciesFound: '種',
    strains: '系統',
    temperature: '水温',
    success: 'ファイルをダウンロードしました',
    zones: '温度管理設備',
    zoneScopeLabel: '他の設置場所での測定記録も含める',
    zoneScopeHelp:
      'それ以外の場合は、選択した設置場所での測定記録のみが対象になります。',
  },
};

export default function ExportsView({
  options,
  language,
  isLoading,
}: {
  options: ExportOptions | null;
  language: Language;
  isLoading: boolean;
}) {
  const [filters, setFilters] = useState<ExportFilters>(emptyFilters);
  const [isDownloading, setIsDownloading] = useState(false);
  const [selectedPreviewBoxId, setSelectedPreviewBoxId] = useState<
    number | null
  >(null);
  const contextSignal = getOrganizationResourceSignal();
  const previewScope = useMemo(
    () => ({ options, contextSignal }),
    [options, contextSignal],
  );
  const [scopedTrendCache, setScopedTrendCache] = useState<{
    scope: unknown;
    details: Record<string, BoxTrendPreview>;
  } | null>(null);
  const trendCache =
    scopedTrendCache?.scope === previewScope
      ? scopedTrendCache.details
      : EMPTY_TREND_CACHE;
  const [eligibilityRequest, setEligibilityRequest] =
    useState<EligibilityRequestState | null>(null);
  const [eligibilityRetryVersion, setEligibilityRetryVersion] = useState(0);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewRetryVersion, setPreviewRetryVersion] = useState(0);
  const [downloadFeedback, setDownloadFeedback] =
    useState<DownloadFeedback | null>(null);
  const previewPanelElementRef = useRef<HTMLDivElement | null>(null);
  const previewMinimumHeightRef = useRef<number | null>(null);
  const previewScrollPositionRef = useRef<number | null>(null);
  const labels = selectLocalCopy(language, copy);
  const invalidPeriod = Boolean(
    filters.dateFrom && filters.dateTo && filters.dateFrom > filters.dateTo,
  );

  const eligibilityQuery = buildEligibilityQuery(filters);
  const eligibilityKey = JSON.stringify([
    eligibilityQuery,
    eligibilityRetryVersion,
  ]);
  const isCurrentEligibility =
    eligibilityRequest?.key === eligibilityKey &&
    eligibilityRequest.options === options &&
    eligibilityRequest.contextSignal === contextSignal &&
    !contextSignal.aborted &&
    !invalidPeriod &&
    !isLoading;
  const eligibility = isCurrentEligibility ? eligibilityRequest.data : null;
  const eligibilityError = isCurrentEligibility
    ? eligibilityRequest.error
    : null;
  const isEligibilityLoading = Boolean(
    options && !invalidPeriod && !eligibility && !eligibilityError,
  );
  const latestMeasurementDates =
    eligibility?.latest_measurement_on_by_box ?? {};
  const downloadQuery = buildExportQuery(filters);
  const message =
    downloadFeedback?.query === downloadQuery ? downloadFeedback.message : null;
  const error =
    downloadFeedback?.query === downloadQuery ? downloadFeedback.error : null;

  useEffect(() => {
    if (!options || invalidPeriod || isLoading || contextSignal.aborted) return;

    const controller = new AbortController();
    const stop = () => controller.abort();
    contextSignal.addEventListener('abort', stop, { once: true });
    setEligibilityRequest({
      key: eligibilityKey,
      options,
      contextSignal,
      data: null,
      error: null,
    });
    const timeoutId = window.setTimeout(async () => {
      if (controller.signal.aborted) return;
      try {
        const nextEligibility = await apiGet<ExportEligibility>(
          `/api/exports/eligible-boxes/${eligibilityQuery ? `?${eligibilityQuery}` : ''}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setEligibilityRequest({
          key: eligibilityKey,
          options,
          contextSignal,
          data: nextEligibility,
          error: null,
        });
      } catch (eligibilityLoadError) {
        if (controller.signal.aborted || isAbortError(eligibilityLoadError))
          return;
        setEligibilityRequest({
          key: eligibilityKey,
          options,
          contextSignal,
          data: null,
          error:
            eligibilityLoadError instanceof Error
              ? eligibilityLoadError.message
              : labels.eligibilityError,
        });
      }
    }, 120);

    return () => {
      window.clearTimeout(timeoutId);
      controller.abort();
      contextSignal.removeEventListener('abort', stop);
    };
  }, [
    contextSignal,
    eligibilityKey,
    eligibilityQuery,
    invalidPeriod,
    isLoading,
    labels.eligibilityError,
    options,
  ]);

  const exportState = useMemo(() => {
    if (!options || !eligibility) return null;

    const eligibleBoxIds = new Set(eligibility.box_ids);
    const eligibleOptions = {
      ...options,
      boxes: options.boxes.filter((box) => eligibleBoxIds.has(box.id)),
    };
    const matchingBoxes = filterBoxes(eligibleOptions, filters);
    const matchingSpeciesIds = new Set(
      matchingBoxes.map((box) => box.species_id),
    );

    return {
      matchingBoxes,
      speciesCount: matchingSpeciesIds.size,
      groups: {
        species: buildSpeciesOptions(
          options,
          withSelected(
            availableIds(eligibleOptions, filters, 'species', 'species_id'),
            filters.species,
          ),
        ),
        strains: buildStrainOptions(
          options,
          withSelected(
            availableIds(eligibleOptions, filters, 'strains', 'strain_id'),
            filters.strains,
          ),
        ),
        zones: buildZoneOptions(
          options,
          new Set(options.zones.map((zone) => zone.id)),
        ),
        boxes: buildBoxOptions(
          options,
          withSelected(
            availableIds(eligibleOptions, filters, 'boxes', 'id'),
            filters.boxes,
          ),
        ),
      },
    };
  }, [eligibility, filters, options]);
  // Keep selected filter labels and zone controls, not unverified eligible choices.
  const filterGroups = exportState?.groups ?? {
    species: options
      ? buildSpeciesOptions(options, new Set(filters.species))
      : [],
    strains: options
      ? buildStrainOptions(options, new Set(filters.strains))
      : [],
    zones: options
      ? buildZoneOptions(options, new Set(options.zones.map((zone) => zone.id)))
      : [],
    boxes: options ? buildBoxOptions(options, new Set(filters.boxes)) : [],
  };
  const hasFilters = (
    Object.keys(emptyFilters) as Array<keyof ExportFilters>
  ).some((key) => {
    const value = filters[key];
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  });
  const previewBoxOptions = useMemo(
    () =>
      exportState && options
        ? buildPreviewBoxOptions(
            exportState.matchingBoxes,
            options,
            latestMeasurementDates,
          )
        : [],
    [exportState, latestMeasurementDates, options],
  );
  const selectedPreviewIndex = previewBoxOptions.findIndex(
    (box) => box.id === selectedPreviewBoxId,
  );
  const selectedPreviewOption =
    selectedPreviewIndex >= 0 ? previewBoxOptions[selectedPreviewIndex] : null;
  const previewWindow = useMemo(
    () =>
      buildPreviewWindow(
        filters.dateFrom,
        filters.dateTo,
        selectedPreviewOption?.latestMeasurementOn ?? null,
      ),
    [
      filters.dateFrom,
      filters.dateTo,
      selectedPreviewOption?.latestMeasurementOn,
    ],
  );
  const selectedPreviewCacheKey =
    selectedPreviewBoxId === null
      ? null
      : [
          selectedPreviewBoxId,
          previewWindow.startDate,
          previewWindow.endDate,
          filters.zones.join(','),
          filters.includeOtherZones ? 'all-zones' : 'selected-zones',
        ].join(':');
  const selectedPreviewDetail =
    selectedPreviewOption === null || selectedPreviewCacheKey === null
      ? null
      : (trendCache[selectedPreviewCacheKey] ?? null);
  const temperatureScope = useMemo(
    () => ({ previewScope, selectedPreviewCacheKey, eligibility }),
    [previewScope, selectedPreviewCacheKey, eligibility],
  );
  const temperatureBoxId =
    selectedPreviewOption && selectedPreviewDetail && !previewError
      ? selectedPreviewOption.id
      : undefined;
  const boxHistory = useBoxHistory(temperatureBoxId, selectedPreviewDetail);
  const historyProjection = useMemo(
    () =>
      projectBoxHistory(
        boxHistory.events,
        selectedPreviewDetail?.locations ?? [],
        selectedPreviewDetail?.biological_measurements.map(
          (point) => point.measured_on,
        ) ?? [],
        createTranslator(language),
      ),
    [boxHistory.events, selectedPreviewDetail, language],
  );
  const temperatureHistory = useTemperatureHistory(
    temperatureBoxId,
    previewWindow.startDate,
    previewWindow.endDate,
    temperatureScope,
  );
  // Historical weeks have no zone metadata and the endpoint does not filter by zone.
  // Do not infer an association from current occupancy or a week's plotting date.
  const restrictTemperatureZones =
    filters.zones.length > 0 && !filters.includeOtherZones;
  const historicalTemperatures = useHistoricalTemperatures(
    restrictTemperatureZones ? undefined : temperatureBoxId,
    previewWindow.startDate,
    previewWindow.endDate,
    temperatureScope,
  );
  const chartTemperatures = useMemo(
    () => [
      ...temperatureHistory.points.filter(
        (point) =>
          !restrictTemperatureZones || filters.zones.includes(point.zone_id),
      ),
      ...weeklyTrendTemperatures(historicalTemperatures.points),
    ],
    [
      temperatureHistory.points,
      historicalTemperatures.points,
      restrictTemperatureZones,
      filters.zones,
    ],
  );

  useEffect(() => {
    if (
      selectedPreviewBoxId !== null &&
      !previewBoxOptions.some((box) => box.id === selectedPreviewBoxId)
    ) {
      setSelectedPreviewBoxId(null);
      setPreviewError(null);
    }
  }, [previewBoxOptions, selectedPreviewBoxId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A retry bumps previewRetryVersion and must reload the preview even though the effect body only reads refs.
  useEffect(() => {
    const controller = new AbortController();
    const stop = () => controller.abort();
    contextSignal.addEventListener('abort', stop, { once: true });

    async function loadSelectedBox() {
      if (
        selectedPreviewOption === null ||
        selectedPreviewBoxId === null ||
        selectedPreviewCacheKey === null ||
        trendCache[selectedPreviewCacheKey] ||
        invalidPeriod ||
        contextSignal.aborted
      ) {
        setIsPreviewLoading(false);
        return;
      }

      setIsPreviewLoading(true);
      setPreviewError(null);

      try {
        const query = new URLSearchParams({
          date_from: previewWindow.startDate,
          date_to: previewWindow.endDate,
        });
        if (filters.zones.length) query.set('zones', filters.zones.join(','));
        if (filters.zones.length && filters.includeOtherZones) {
          query.set('include_other_zones', 'true');
        }
        const detail = await apiGet<BoxTrendPreview>(
          `/api/exports/boxes/${selectedPreviewBoxId}/trend/?${query}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setScopedTrendCache((current) => {
          const next = {
            ...(current?.scope === previewScope ? current.details : {}),
            [selectedPreviewCacheKey]: detail,
          };
          const keys = Object.keys(next);
          if (keys.length > 20) delete next[keys[0]];
          return { scope: previewScope, details: next };
        });
      } catch (previewLoadError) {
        if (controller.signal.aborted || isAbortError(previewLoadError)) return;
        setPreviewError(
          previewLoadError instanceof Error
            ? previewLoadError.message
            : labels.previewError,
        );
      } finally {
        if (!controller.signal.aborted) setIsPreviewLoading(false);
      }
    }

    void loadSelectedBox();

    return () => {
      controller.abort();
      contextSignal.removeEventListener('abort', stop);
    };
  }, [
    contextSignal,
    previewScope,
    invalidPeriod,
    labels.previewError,
    filters.includeOtherZones,
    filters.zones,
    previewWindow.endDate,
    previewWindow.startDate,
    selectedPreviewBoxId,
    selectedPreviewCacheKey,
    selectedPreviewOption,
    previewRetryVersion,
    trendCache,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Scroll restoration must re-run when the previewed box changes, even though the body only reads refs.
  useLayoutEffect(() => {
    const scrollPosition = previewScrollPositionRef.current;
    if (scrollPosition === null) return;

    window.scrollTo(0, scrollPosition);
    const frame = window.requestAnimationFrame(() => {
      window.scrollTo(0, scrollPosition);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selectedPreviewBoxId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The preview is re-measured on load, error and detail changes, not only on box identity.
  useLayoutEffect(() => {
    const scrollPosition = previewScrollPositionRef.current;
    if (scrollPosition === null || isPreviewLoading) return;

    const frame = window.requestAnimationFrame(() => {
      window.scrollTo(0, scrollPosition);
      previewScrollPositionRef.current = null;
      previewMinimumHeightRef.current = null;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isPreviewLoading, previewError, selectedPreviewDetail]);

  function updateDate(key: 'dateFrom' | 'dateTo', value: string) {
    setFilters((current) => ({ ...current, [key]: value }));
    clearFeedback();
  }

  function toggleFilter(key: FilterKey, id: number) {
    setFilters((current) => {
      const nextValues = current[key].includes(id)
        ? current[key].filter((value) => value !== id)
        : [...current[key], id];
      return {
        ...current,
        [key]: nextValues,
        includeOtherZones:
          key === 'zones' && nextValues.length === 0
            ? false
            : current.includeOtherZones,
      };
    });
    clearFeedback();
  }

  function clearFilter(key: FilterKey) {
    setFilters((current) => ({
      ...current,
      [key]: [],
      includeOtherZones: key === 'zones' ? false : current.includeOtherZones,
    }));
    clearFeedback();
  }

  function clearFeedback() {
    setDownloadFeedback(null);
  }

  async function handleDownload() {
    if (
      !exportState?.matchingBoxes.length ||
      invalidPeriod ||
      isEligibilityLoading ||
      isDownloading
    )
      return;

    setIsDownloading(true);
    clearFeedback();

    try {
      const query = buildExportQuery(filters);
      const fileName = await apiDownload(
        `/api/exports/measurements.csv${query ? `?${query}` : ''}`,
      );
      setDownloadFeedback({
        query: downloadQuery,
        message: `${labels.success} : ${fileName}`,
      });
    } catch (downloadError) {
      setDownloadFeedback({
        query: downloadQuery,
        error:
          downloadError instanceof Error ? downloadError.message : labels.error,
      });
    } finally {
      setIsDownloading(false);
    }
  }

  if (isLoading || !options) {
    return <PageLoader variant="exports" label={labels.previewLoading} />;
  }

  function selectPreviewBox(boxId: number) {
    if (
      !exportState ||
      !previewBoxOptions.some((box) => box.id === boxId) ||
      boxId === selectedPreviewBoxId
    )
      return;
    const currentPanelHeight =
      previewPanelElementRef.current?.getBoundingClientRect().height;
    if (currentPanelHeight) {
      previewMinimumHeightRef.current = Math.max(
        previewMinimumHeightRef.current ?? 0,
        Math.ceil(currentPanelHeight),
      );
    }
    previewScrollPositionRef.current = window.scrollY;
    setIsPreviewLoading(true);
    setSelectedPreviewBoxId(boxId);
    setPreviewError(null);
  }

  const visiblePreviewMeasurements = selectedPreviewDetail
    ? selectedPreviewDetail.biological_measurements
        .filter(
          (measurement) =>
            measurement.measured_on >= previewWindow.startDate &&
            measurement.measured_on <= previewWindow.endDate,
        )
        .sort((left, right) =>
          left.measured_on.localeCompare(right.measured_on),
        )
    : [];
  const visiblePreviewMeasurementCount = visiblePreviewMeasurements.length;

  function selectAdjacentPreviewBox(offset: number) {
    const nextIndex = selectedPreviewIndex + offset;
    const nextBox = previewBoxOptions[nextIndex];
    if (!nextBox) return;
    selectPreviewBox(nextBox.id);
  }

  return (
    <section className="export-page">
      <section className="export-step export-period-step">
        <header className="export-step-heading">
          <h2>{labels.periodTitle}</h2>
          <span>
            {filters.dateFrom || filters.dateTo
              ? formatPeriod(filters.dateFrom, filters.dateTo, language)
              : labels.allHistory}
          </span>
        </header>

        <div className="export-period">
          <label>
            {labels.dateFrom}
            <input
              type="date"
              max={filters.dateTo || undefined}
              value={filters.dateFrom}
              onChange={(event) => updateDate('dateFrom', event.target.value)}
            />
          </label>
          <span className="export-period-separator" aria-hidden="true">
            {labels.dateRangeSeparator}
          </span>
          <label>
            {labels.dateTo}
            <input
              type="date"
              min={filters.dateFrom || undefined}
              value={filters.dateTo}
              onChange={(event) => updateDate('dateTo', event.target.value)}
            />
          </label>
        </div>
        {invalidPeriod ? (
          <p className="inline-error">{labels.invalidPeriod}</p>
        ) : null}
      </section>

      <section className="export-step">
        <header className="export-step-heading">
          <h2>{labels.filtersTitle}</h2>
          {hasFilters ? (
            <button
              className="export-reset"
              type="button"
              onClick={() => {
                setFilters(emptyFilters);
                clearFeedback();
              }}
            >
              {labels.reset}
            </button>
          ) : null}
        </header>

        <div className="export-filter-list">
          <FilterDisclosure
            title={labels.species}
            options={filterGroups.species}
            disabled={!exportState}
            selectedIds={filters.species}
            labels={labels}
            searchable
            searchLabel={labels.searchSpecies}
            searchPlaceholder={labels.searchSpeciesPlaceholder}
            onToggle={(id) => toggleFilter('species', id)}
            onClear={() => clearFilter('species')}
          />
          <FilterDisclosure
            title={labels.strains}
            options={filterGroups.strains}
            disabled={!exportState}
            selectedIds={filters.strains}
            labels={labels}
            searchable
            searchLabel={labels.searchStrains}
            searchPlaceholder={labels.searchStrainsPlaceholder}
            onToggle={(id) => toggleFilter('strains', id)}
            onClear={() => clearFilter('strains')}
          />
          <FilterDisclosure
            title={labels.zones}
            options={filterGroups.zones}
            selectedIds={filters.zones}
            labels={labels}
            onToggle={(id) => toggleFilter('zones', id)}
            onClear={() => clearFilter('zones')}
            extraContent={
              filters.zones.length ? (
                <label className="export-zone-scope">
                  <input
                    type="checkbox"
                    checked={filters.includeOtherZones}
                    onChange={(event) => {
                      setFilters((current) => ({
                        ...current,
                        includeOtherZones: event.target.checked,
                      }));
                      clearFeedback();
                    }}
                  />
                  <span>
                    <strong>{labels.zoneScopeLabel}</strong>
                    <small>{labels.zoneScopeHelp}</small>
                  </span>
                </label>
              ) : null
            }
          />
          <FilterDisclosure
            title={labels.boxes}
            options={filterGroups.boxes}
            disabled={!exportState}
            selectedIds={filters.boxes}
            labels={labels}
            searchable
            onToggle={(id) => toggleFilter('boxes', id)}
            onClear={() => clearFilter('boxes')}
          />
        </div>
      </section>

      <section className="export-preview">
        <header className="export-step-heading">
          <div>
            <h2>{labels.selectedMeasurementsTitle}</h2>
            <p>{labels.boxPreviewHelp}</p>
          </div>
          {exportState ? (
            <span aria-live="polite">
              {previewBoxOptions.length} {labels.boxesFound}
            </span>
          ) : null}
        </header>

        {isEligibilityLoading ? (
          <div className="export-chart-state" role="status" aria-busy="true">
            {translations[language].loading}
          </div>
        ) : null}
        {eligibilityError ? (
          <div className="export-chart-state is-error" role="alert">
            <p>{eligibilityError}</p>
            <button
              type="button"
              onClick={() =>
                setEligibilityRetryVersion((current) => current + 1)
              }
            >
              {translations[language].reloadAction}
            </button>
          </div>
        ) : null}
        {exportState ? (
          <div className="export-preview-selector">
            <button
              type="button"
              title={labels.previousBox}
              aria-label={labels.previousBox}
              disabled={selectedPreviewIndex <= 0}
              onClick={() => selectAdjacentPreviewBox(-1)}
            >
              <PolypbaseIcon name="chevron-left" size={18} />
            </button>
            <PreviewBoxPicker
              emptyLabel={labels.noPreviewBox}
              label={labels.selectPreviewBox}
              placeholder={labels.selectPreviewBoxPlaceholder}
              resultsLabel={labels.boxesFound}
              searchLabel={labels.searchBoxes}
              searchPlaceholder={labels.searchPreviewBoxPlaceholder}
              paginationLabel={labels.previewPagination}
              paginationNextLabel={labels.previewPaginationNext}
              paginationPageLabel={labels.previewPaginationPage}
              paginationPreviousLabel={labels.previewPaginationPrevious}
              options={previewBoxOptions}
              selectedId={selectedPreviewBoxId}
              onSelect={selectPreviewBox}
            />
            <button
              type="button"
              title={labels.nextBox}
              aria-label={labels.nextBox}
              disabled={
                selectedPreviewIndex < 0 ||
                selectedPreviewIndex >= previewBoxOptions.length - 1
              }
              onClick={() => selectAdjacentPreviewBox(1)}
            >
              <PolypbaseIcon name="chevron-right" size={18} />
            </button>
          </div>
        ) : null}

        {exportState && isPreviewLoading ? (
          <div
            ref={previewPanelElementRef}
            className="export-chart-state"
            style={{ minHeight: previewMinimumHeightRef.current ?? undefined }}
            aria-busy="true"
          >
            {labels.previewLoading}
          </div>
        ) : null}
        {exportState && selectedPreviewOption && previewError ? (
          <div className="export-chart-state is-error" role="alert">
            <p>{previewError}</p>
            <button
              type="button"
              onClick={() => {
                setPreviewError(null);
                setIsPreviewLoading(true);
                setPreviewRetryVersion((current) => current + 1);
              }}
            >
              {translations[language].reloadAction}
            </button>
          </div>
        ) : null}
        {exportState && !selectedPreviewOption && !isPreviewLoading ? (
          <div className="export-chart-state is-empty">
            {previewBoxOptions.length ? labels.boxPreviewHelp : labels.noBoxes}
          </div>
        ) : null}
        {selectedPreviewOption && selectedPreviewDetail && !previewError ? (
          <div
            ref={previewPanelElementRef}
            className={`export-trend-panel${visiblePreviewMeasurementCount || chartTemperatures.length ? '' : ' is-empty'}`}
          >
            <section className="export-trend-overview">
              <dl className="export-trend-context">
                <div>
                  <dt>{labels.previewPeriod}</dt>
                  <dd>
                    {formatPeriod(
                      previewWindow.startDate,
                      previewWindow.endDate,
                      language,
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{labels.previewZone}</dt>
                  <dd>{selectedPreviewOption.zone || labels.noLocation}</dd>
                </div>
                <div>
                  <dt>{labels.previewMeasurements}</dt>
                  <dd>{visiblePreviewMeasurementCount}</dd>
                </div>
              </dl>
            </section>
            <BoxHistoryStatus history={boxHistory} language={language} />
            <BiologicalTrendChart
              temperatures={chartTemperatures}
              temperatureStatus={
                <>
                  <TemperatureHistoryStatus
                    {...temperatureHistory}
                    language={language}
                  />
                  <HistoricalTemperatureStatus
                    {...historicalTemperatures}
                    language={language}
                  />
                </>
              }
              startDate={previewWindow.startDate}
              endDate={previewWindow.endDate}
              measurements={visiblePreviewMeasurements.map((measurement) => ({
                id: measurement.id,
                date: measurement.measured_on,
                polypCount: measurement.polyp_count,
                ephyraeCount: measurement.ephyrae_count,
                salinity: measurement.salinity_psu,
                user_identity: measurement.user_identity,
                note: measurement.notes,
                isInitial: measurement.origin === 'box_creation',
              }))}
              locations={historyProjection.locations}
              events={historyProjection.events}
              selectionScope={selectedPreviewDetail.id}
              labels={{
                chartTitle: labels.previewTitle,
                closeDetail: translations[language].close,
                empty: labels.previewEmpty,
                enteredBy: language === 'fr' ? 'Saisi par' : 'Entered by',
                initialCount: translations[language].historyInitialMeasurement,
                historicalUser: translations[language].historicalUser,
                ephyrae: language === 'fr' ? 'Éphyrules' : 'Ephyrae',
                location: language === 'fr' ? 'Emplacement' : 'Location',
                missingReading:
                  language === 'fr'
                    ? 'Période sans relevé'
                    : 'Period without measurement',
                locationChange: translations[language].locationPeriodChange,
                locationChangeNote:
                  translations[language].locationPeriodChangeNote,
                movement: translations[language].movementEvent,
                movementAtBoundaryNote:
                  translations[language].movementAtPeriodBoundaryNote,
                observation: language === 'fr' ? 'Observation' : 'Observation',
                polyps: language === 'fr' ? 'Polypes' : 'Polyps',
                salinity: 'PSU',
                temperature: translations[language].temperature,
                dailyTemperature:
                  translations[language].dailyTemperatureAggregate,
                temperatureMultipleSources:
                  translations[language].temperatureMultipleSources,
                temperatureCombinedSources:
                  translations[language].temperatureCombinedSources,
                temperatureHistoricalSource:
                  translations[language].temperatureHistoricalSource,
                historicalTemperature: translations[language].temperature,
                historicalWeek:
                  translations[language].historicalTemperatureWeek,
                historicalPeriod:
                  translations[language].historicalTemperaturePeriod,
                temperatureOutsideScale:
                  translations[language].temperatureOutsideScale,
                selectReading:
                  language === 'fr'
                    ? 'Sélectionnez un point pour consulter le relevé.'
                    : 'Select a point to review the measurement.',
                selectedReading: labels.previewReading,
              }}
            />
          </div>
        ) : null}
      </section>

      <section className="export-review">
        <div>
          {exportState?.matchingBoxes.length ? (
            <p className="export-review-count">
              <strong>{exportState.matchingBoxes.length}</strong>{' '}
              {labels.boxesFound}
              <strong>{exportState.speciesCount}</strong> {labels.speciesFound}
            </p>
          ) : exportState ? (
            <p className="export-no-result">{labels.noBoxes}</p>
          ) : null}
          <p className="export-format">
            <strong>{labels.format}</strong>
            <span>{labels.formatHelp}</span>
          </p>
        </div>

        <button
          type="button"
          disabled={
            isDownloading ||
            isEligibilityLoading ||
            invalidPeriod ||
            !exportState?.matchingBoxes.length
          }
          onClick={handleDownload}
        >
          <span className="button-icon-label">
            {!isDownloading ? (
              <PolypbaseIcon name="download" size={18} />
            ) : null}
            {isDownloading ? labels.downloading : labels.download}
          </span>
        </button>
      </section>

      {message ? (
        <p className="inline-success export-feedback">{message}</p>
      ) : null}
      {error ? <p className="inline-error export-feedback">{error}</p> : null}
    </section>
  );
}

function PreviewBoxPicker({
  emptyLabel,
  label,
  onSelect,
  options,
  paginationLabel,
  paginationNextLabel,
  paginationPageLabel,
  paginationPreviousLabel,
  placeholder,
  resultsLabel,
  searchLabel,
  searchPlaceholder,
  selectedId,
}: {
  emptyLabel: string;
  label: string;
  onSelect: (boxId: number) => void;
  options: PreviewBoxOption[];
  paginationLabel: string;
  paginationNextLabel: string;
  paginationPageLabel: string;
  paginationPreviousLabel: string;
  placeholder: string;
  resultsLabel: string;
  searchLabel: string;
  searchPlaceholder: string;
  selectedId: number | null;
}) {
  const selectedOption =
    options.find((option) => option.id === selectedId) ?? null;
  const selectedIndex = options.findIndex((option) => option.id === selectedId);
  const [query, setQuery] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const [page, setPage] = useState(0);
  const optionsElementRef = useRef<HTMLDivElement | null>(null);
  const queryTokens = normalizeSearchText(query).split(/\s+/).filter(Boolean);
  const matchingOptions = queryTokens.length
    ? options.filter((option) => {
        const searchableText = normalizeSearchText(
          [option.label, option.detail, option.zone].filter(Boolean).join(' '),
        );
        return queryTokens.every((token) =>
          matchesSearchToken(searchableText, token),
        );
      })
    : options;
  const pageCount = Math.ceil(
    matchingOptions.length / PREVIEW_PICKER_PAGE_SIZE,
  );
  const currentPage = pageCount ? Math.min(page, pageCount - 1) : 0;
  const pageStart = currentPage * PREVIEW_PICKER_PAGE_SIZE;
  const visibleOptions = matchingOptions.slice(
    pageStart,
    pageStart + PREVIEW_PICKER_PAGE_SIZE,
  );
  const paginationItems = buildPaginationItems(currentPage, pageCount);

  function selectOption(option: PreviewBoxOption) {
    onSelect(option.id);
    setQuery('');
    setIsOpen(false);
  }

  function goToPage(nextPage: number) {
    setPage(Math.min(Math.max(0, nextPage), Math.max(0, pageCount - 1)));
    if (optionsElementRef.current) optionsElementRef.current.scrollTop = 0;
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: The picker closes when focus leaves the whole dropdown, options included.
    <div
      className="export-preview-picker"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setIsOpen(false);
          setQuery('');
        }
      }}
    >
      <button
        className="export-preview-picker-trigger"
        type="button"
        aria-expanded={isOpen}
        aria-controls="export-preview-box-options"
        aria-haspopup="listbox"
        onClick={() => {
          if (!isOpen) {
            setPage(
              selectedIndex < 0
                ? 0
                : Math.floor(selectedIndex / PREVIEW_PICKER_PAGE_SIZE),
            );
          }
          setIsOpen((current) => !current);
          setQuery('');
        }}
      >
        <span>
          <small>{label}</small>
          <strong>{selectedOption?.label ?? placeholder}</strong>
          {selectedOption ? <em>{selectedOption.detail}</em> : null}
        </span>
      </button>
      {isOpen ? (
        <div className="export-preview-picker-panel">
          <label className="export-preview-picker-search">
            <span>{searchLabel}</span>
            {/* biome-ignore-start lint/a11y/noAutofocus: The dropdown search is the primary control when the picker opens. */}
            <input
              type="search"
              role="combobox"
              autoComplete="off"
              autoFocus
              aria-expanded="true"
              aria-controls="export-preview-box-options"
              placeholder={searchPlaceholder}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setIsOpen(false);
                  setQuery('');
                } else if (event.key === 'Enter' && visibleOptions[0]) {
                  event.preventDefault();
                  selectOption(visibleOptions[0]);
                }
              }}
            />
            {/* biome-ignore-end lint/a11y/noAutofocus: The dropdown search is the primary control when the picker opens. */}
          </label>
          <div className="export-preview-picker-summary">
            <strong>{matchingOptions.length}</strong>
            <span>{resultsLabel}</span>
          </div>
          <div
            ref={optionsElementRef}
            id="export-preview-box-options"
            className="export-preview-picker-options"
            role="listbox"
          >
            {visibleOptions.map((option) => (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={option.id === selectedId}
                onClick={() => selectOption(option)}
              >
                <strong>{option.label}</strong>
                <span>{option.detail}</span>
                <small>{option.zone ?? ''}</small>
              </button>
            ))}
            {!visibleOptions.length ? <p>{emptyLabel}</p> : null}
          </div>
          {pageCount > 1 ? (
            <nav
              className="export-preview-picker-pagination"
              aria-label={paginationLabel}
            >
              <button
                type="button"
                aria-label={paginationPreviousLabel}
                disabled={currentPage === 0}
                onClick={() => goToPage(currentPage - 1)}
              >
                <PolypbaseIcon name="chevron-left" size={15} />
              </button>
              {paginationItems.map((item) => {
                const page = item.page;
                if (page === null) {
                  return (
                    <span key={item.key} aria-hidden="true">
                      ...
                    </span>
                  );
                }
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-current={page === currentPage ? 'page' : undefined}
                    aria-label={`${paginationPageLabel} ${page + 1}`}
                    onClick={() => goToPage(page)}
                  >
                    {page + 1}
                  </button>
                );
              })}
              <button
                type="button"
                aria-label={paginationNextLabel}
                disabled={currentPage === pageCount - 1}
                onClick={() => goToPage(currentPage + 1)}
              >
                <PolypbaseIcon name="chevron-right" size={15} />
              </button>
            </nav>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type PaginationItem = { key: string; page: number | null };

function buildPaginationItems(
  currentPage: number,
  pageCount: number,
): PaginationItem[] {
  if (pageCount <= 7)
    return Array.from({ length: pageCount }, (_, index) => ({
      key: `page-${index}`,
      page: index,
    }));

  const pages = new Set<number>([0, pageCount - 1]);
  if (currentPage <= 3) {
    [1, 2, 3, 4].forEach((page) => {
      pages.add(page);
    });
  } else if (currentPage >= pageCount - 4) {
    for (let page = pageCount - 5; page < pageCount - 1; page += 1)
      pages.add(page);
  } else {
    [currentPage - 1, currentPage, currentPage + 1].forEach((page) => {
      pages.add(page);
    });
  }

  const sortedPages = Array.from(pages).sort((left, right) => left - right);
  const items: PaginationItem[] = [];
  sortedPages.forEach((page, index) => {
    const previousPage = sortedPages[index - 1];
    if (index > 0 && page - previousPage > 1)
      items.push({ key: `ellipsis-after-${previousPage}`, page: null });
    items.push({ key: `page-${page}`, page });
  });
  return items;
}

function normalizeSearchText(value: string) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLocaleLowerCase();
}

function matchesSearchToken(searchableText: string, token: string) {
  if (!/^\d+(?:[.,]\d+)?$/.test(token)) return searchableText.includes(token);
  const escapedToken = token.replaceAll('.', '\\.');
  return new RegExp(`(^|\\D)${escapedToken}(?=\\D|$)`).test(searchableText);
}

function FilterDisclosure({
  title,
  options,
  selectedIds,
  labels,
  searchable = false,
  disabled = false,
  searchLabel,
  searchPlaceholder,
  extraContent,
  onToggle,
  onClear,
}: {
  title: string;
  options: FilterOption[];
  selectedIds: number[];
  labels: (typeof copy)[Language];
  searchable?: boolean;
  disabled?: boolean;
  searchLabel?: string;
  searchPlaceholder?: string;
  extraContent?: ReactNode;
  onToggle: (id: number) => void;
  onClear: () => void;
}) {
  const [query, setQuery] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const selectedOptions = options.filter((option) =>
    selectedIds.includes(option.id),
  );
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const matchingOptions = normalizedQuery
    ? options.filter((option) =>
        [option.label, option.detail]
          .filter((value): value is string => Boolean(value))
          .some((value) => value.toLocaleLowerCase().includes(normalizedQuery)),
      )
    : options;
  const visibleOptions = searchable
    ? matchingOptions.slice(0, 60)
    : matchingOptions;
  const summary =
    selectedOptions.length === 0
      ? labels.all
      : selectedOptions.length <= 2
        ? selectedOptions.map((option) => option.label).join(', ')
        : `${selectedOptions.length} ${labels.selected}`;

  return (
    <details
      className="export-filter"
      onToggle={(event) => setIsOpen(event.currentTarget.open)}
    >
      <summary>
        <strong>{title}</strong>
        <span>{summary}</span>
      </summary>
      {isOpen ? (
        <div className="export-filter-content">
          <div className="export-filter-actions">
            {!disabled ? (
              <span>
                {matchingOptions.length} {labels.optionCount}
              </span>
            ) : null}
            {selectedIds.length ? (
              <button type="button" onClick={onClear}>
                {labels.clear}
              </button>
            ) : null}
          </div>
          {searchable ? (
            <label className="export-box-search">
              <span>{searchLabel ?? labels.searchBoxes}</span>
              <input
                type="search"
                value={query}
                placeholder={searchPlaceholder ?? labels.searchBoxesPlaceholder}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
          ) : null}
          <div className="export-filter-options">
            {!disabled && !visibleOptions.length ? (
              <span className="muted">{labels.empty}</span>
            ) : null}
            {visibleOptions.map((option) => (
              <label key={option.id}>
                <input
                  type="checkbox"
                  checked={selectedIds.includes(option.id)}
                  disabled={disabled}
                  onChange={() => onToggle(option.id)}
                />
                <span>
                  <strong>{option.label}</strong>
                  {option.detail ? <small>{option.detail}</small> : null}
                </span>
              </label>
            ))}
          </div>
          {matchingOptions.length > visibleOptions.length ? (
            <p className="export-filter-limit">
              {visibleOptions.length} / {matchingOptions.length}
            </p>
          ) : null}
          {extraContent}
        </div>
      ) : null}
    </details>
  );
}

function filterBoxes(
  options: ExportOptions,
  filters: ExportFilters,
  excludedFilter?: FilterKey,
) {
  return options.boxes.filter((box) => {
    return (
      matchesFilter(
        filters.species,
        box.species_id,
        excludedFilter === 'species',
      ) &&
      matchesFilter(
        filters.strains,
        box.strain_id,
        excludedFilter === 'strains',
      ) &&
      matchesFilter(filters.boxes, box.id, excludedFilter === 'boxes')
    );
  });
}

function matchesFilter(
  values: number[],
  value: number | null,
  excluded: boolean,
) {
  return (
    excluded ||
    values.length === 0 ||
    (value !== null && values.includes(value))
  );
}

function buildExportQuery(filters: ExportFilters) {
  const params = new URLSearchParams();
  for (const key of ['species', 'strains', 'boxes', 'zones'] as FilterKey[]) {
    if (filters[key].length) params.set(key, filters[key].join(','));
  }
  if (filters.dateFrom) params.set('date_from', filters.dateFrom);
  if (filters.dateTo) params.set('date_to', filters.dateTo);
  if (filters.zones.length && filters.includeOtherZones) {
    params.set('include_other_zones', 'true');
  }
  return params.toString();
}

function buildEligibilityQuery(filters: ExportFilters) {
  const params = new URLSearchParams();
  if (filters.zones.length) params.set('zones', filters.zones.join(','));
  if (filters.dateFrom) params.set('date_from', filters.dateFrom);
  if (filters.dateTo) params.set('date_to', filters.dateTo);
  if (filters.zones.length && filters.includeOtherZones) {
    params.set('include_other_zones', 'true');
  }
  return params.toString();
}

function availableIds(
  options: ExportOptions,
  filters: ExportFilters,
  excludedFilter: FilterKey,
  field: 'id' | 'species_id' | 'strain_id' | 'thermal_zone_id',
) {
  return new Set(
    filterBoxes(options, filters, excludedFilter)
      .map((box) => box[field])
      .filter((value): value is number => value !== null),
  );
}

function withSelected(available: Set<number>, selectedIds: number[]) {
  selectedIds.forEach((id) => {
    available.add(id);
  });
  return available;
}

function buildSpeciesOptions(
  options: ExportOptions,
  available: Set<number>,
): FilterOption[] {
  return options.species
    .filter((species) => available.has(species.id))
    .map((species) => ({ id: species.id, label: species.name }));
}

function buildStrainOptions(
  options: ExportOptions,
  available: Set<number>,
): FilterOption[] {
  return options.strains
    .filter((strain) => available.has(strain.id))
    .map((strain) => ({
      id: strain.id,
      label: strain.code,
      detail: strain.species_name,
    }));
}

function buildZoneOptions(
  options: ExportOptions,
  available: Set<number>,
): FilterOption[] {
  return options.zones
    .filter((zone) => available.has(zone.id))
    .map((zone) => ({
      id: zone.id,
      label: zone.name,
    }));
}

function buildBoxOptions(
  options: ExportOptions,
  available: Set<number>,
): FilterOption[] {
  return options.boxes
    .filter((box) => available.has(box.id))
    .map((box) => ({
      id: box.id,
      label: box.global_code,
      detail: box.local_code || undefined,
    }));
}

function buildPreviewBoxOptions(
  boxes: ExportOptions['boxes'],
  options: ExportOptions,
  latestMeasurementDates: Record<string, string>,
): PreviewBoxOption[] {
  const speciesById = new Map(
    options.species.map((species) => [species.id, species.name]),
  );
  const strainsById = new Map(
    options.strains.map((strain) => [strain.id, strain]),
  );
  const zonesById = new Map(options.zones.map((zone) => [zone.id, zone.name]));

  return boxes
    .map((box) => {
      const strain = strainsById.get(box.strain_id);
      return {
        id: box.id,
        label: box.global_code,
        detail: [speciesById.get(box.species_id), strain?.code]
          .filter(Boolean)
          .join(', '),
        latestMeasurementOn: latestMeasurementDates[String(box.id)] ?? null,
        zone:
          box.thermal_zone_id === null
            ? null
            : (zonesById.get(box.thermal_zone_id) ?? null),
      };
    })
    .sort((left, right) => left.label.localeCompare(right.label));
}

function buildPreviewWindow(
  dateFrom: string,
  dateTo: string,
  latestMeasurementOn: string | null,
) {
  if (!dateFrom && !dateTo && latestMeasurementOn) {
    const sourceDates = [latestMeasurementOn];
    const offset = getLatestChartWindowOffset(sourceDates);
    const chartWindow = buildChartWindow(sourceDates, offset, 6);
    return {
      endDate: chartWindow.endDate,
      startDate: chartWindow.startDate,
    };
  }

  const today = toChartDateString(new Date());
  let endDate = dateTo || today;
  if (dateFrom && !dateTo && dateFrom > endDate) endDate = dateFrom;

  return {
    endDate,
    startDate:
      dateFrom ||
      (dateTo
        ? toChartDateString(addChartMonths(parseChartDate(dateTo), -6))
        : toChartDateString(addChartMonths(parseChartDate(endDate), -6))),
  };
}

function isAbortError(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError';
}

function formatPeriod(dateFrom: string, dateTo: string, language: Language) {
  const formatter = new Intl.DateTimeFormat(getLanguageLocale(language), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  const start = dateFrom
    ? formatter.format(new Date(`${dateFrom}T00:00:00`))
    : '…';
  const end = dateTo ? formatter.format(new Date(`${dateTo}T00:00:00`)) : '…';
  return language === 'fr'
    ? `du ${start} au ${end}`
    : `from ${start} to ${end}`;
}
