import type { OverviewSortOrder } from '../components/OverviewFilterBar';
import type {
  OverviewFocusFilter,
  OverviewGrouping,
} from '../components/overviewPlanning';
import type {
  OverviewChartBatchBox,
  OverviewResponse,
  OverviewTemperaturePoint,
} from '../types';

export type OverviewChartData = OverviewChartBatchBox & {
  temperatures: OverviewTemperaturePoint[];
  history_complete: boolean;
};

export type OverviewViewState = {
  species: string;
  grouping: OverviewGrouping | null;
  sort: OverviewSortOrder;
  focus: OverviewFocusFilter;
  query: string;
  editing: boolean;
  shown: number;
  scroll: number;
};

export type OverviewEditorState = {
  query: string;
  grouping: OverviewGrouping | null;
  sort: OverviewSortOrder;
  species: string;
  locations: string;
};

const CHART_LIMIT = 96;
// Serialized UTF-16 bytes are a budgeting proxy, not a JS heap measurement.
const CHART_BYTES = 16 * 1024 * 1024;

type Chart = { data: OverviewChartData; cycle: number; bytes: number };

export class OverviewMemory {
  page: OverviewResponse | null = null;
  clientDay: string | null = null;
  expiredReferenceRetried: string | null = null;
  view: OverviewViewState = {
    species: '',
    grouping: null,
    sort: 'oldest',
    focus: 'all',
    query: '',
    editing: false,
    shown: 12,
    scroll: 0,
  };
  editor: OverviewEditorState = {
    query: '',
    grouping: null,
    sort: 'oldest',
    species: '',
    locations: '',
  };
  anchor: { id: string; top: number } | null = null;
  near = new Set<number>();
  chartHeights = new Map<number, number>();
  chartHeight: number | undefined;
  charts = new Map<number, Chart>();
  private bytes = 0;

  get keepMounted() {
    return (
      this.page != null && !this.view.editing && this.view.shown <= CHART_LIMIT
    );
  }

  put(data: OverviewChartData, cycle: number, pinned: ReadonlySet<number>) {
    const encoded = JSON.stringify(data);
    const bytes = 2 * encoded.length;
    const previous = this.charts.get(data.id);
    const chart =
      previous?.bytes === bytes && JSON.stringify(previous.data) === encoded
        ? previous.data
        : data;
    this.remove(data.id);
    this.charts.set(data.id, { data: chart, cycle, bytes });
    this.bytes += bytes;
    this.trim(pinned);
  }

  trim(pinned: ReadonlySet<number>) {
    for (const id of this.charts.keys()) {
      if (this.charts.size <= CHART_LIMIT && this.bytes <= CHART_BYTES) break;
      if (!pinned.has(id)) this.remove(id);
    }
  }

  rememberHeight(id: number, height: number) {
    if (!height) return;
    this.chartHeights.set(id, height);
    this.chartHeight = height;
  }

  prune(ids: ReadonlySet<number>) {
    for (const id of this.chartHeights.keys())
      if (!ids.has(id)) this.chartHeights.delete(id);
    for (const id of this.charts.keys()) if (!ids.has(id)) this.remove(id);
  }

  private remove(id: number) {
    this.bytes -= this.charts.get(id)?.bytes ?? 0;
    this.charts.delete(id);
  }
}
