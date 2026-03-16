import type { ColumnMetadata } from '../drivers/interfaces';
import type { NativeChartResponse, NativeChartType } from '../native/nativeBinding';
import {
  detectChartCapability,
  type ChartCapability,
  type ChartColumnOption,
  type ResultChartType,
  type ResultViewMode,
} from './charting';
import type { ResultChartViewModel } from './types';

export interface ResolvedChartState {
  readonly chartCapability: ChartCapability;
  readonly chartType: ResultChartType;
  readonly chartXColumnIndex?: number;
  readonly chartYColumnIndex?: number;
  readonly viewMode: ResultViewMode;
  readonly cacheInvalidated: boolean;
}

export function resolveChartState(options: {
  readonly columns: readonly ColumnMetadata[];
  readonly chartType: ResultChartType;
  readonly chartXColumnIndex?: number;
  readonly chartYColumnIndex?: number;
  readonly viewMode: ResultViewMode;
  readonly hasExplicitViewMode: boolean;
  readonly preferredViewMode: ResultViewMode;
  readonly preferredChartType: ResultChartType;
}): ResolvedChartState {
  const chartCapability = detectChartCapability(options.columns, options.preferredChartType);

  if (!chartCapability.available) {
    return {
      chartCapability,
      chartType: options.chartType,
      chartXColumnIndex: undefined,
      chartYColumnIndex: undefined,
      viewMode: 'grid',
      cacheInvalidated: true,
    };
  }

  let chartType = options.chartType;
  if (!chartCapability.supportedTypes.includes(chartType)) {
    chartType = chartCapability.recommendedType ?? chartCapability.supportedTypes[0] ?? chartType;
  }

  let chartXColumnIndex = options.chartXColumnIndex ?? chartCapability.recommendedXColumnIndex;
  let chartYColumnIndex = options.chartYColumnIndex ?? chartCapability.recommendedYColumnIndex;
  const xOptions = getChartXOptions(chartCapability, chartType);
  const yOptions = getChartYOptions(chartCapability);

  if (!xOptions.some((option) => option.index === chartXColumnIndex)) {
    chartXColumnIndex = xOptions[0]?.index ?? chartCapability.recommendedXColumnIndex;
  }

  if (!yOptions.some((option) => option.index === chartYColumnIndex)) {
    chartYColumnIndex = yOptions[0]?.index ?? chartCapability.recommendedYColumnIndex;
  }

  chartYColumnIndex = ensureScatterAxesDiffer(chartType, chartXColumnIndex, chartYColumnIndex, yOptions);

  return {
    chartCapability,
    chartType,
    chartXColumnIndex,
    chartYColumnIndex,
    viewMode:
      !options.hasExplicitViewMode && options.preferredViewMode === 'chart'
        ? 'chart'
        : options.viewMode,
    cacheInvalidated:
      chartType !== options.chartType ||
      chartXColumnIndex !== options.chartXColumnIndex ||
      chartYColumnIndex !== options.chartYColumnIndex,
  };
}

export function buildChartViewModel(options: {
  readonly chartCapability: ChartCapability;
  readonly chartType: ResultChartType;
  readonly chartXColumnIndex?: number;
  readonly chartYColumnIndex?: number;
  readonly viewMode: ResultViewMode;
  readonly chartRespectTheme: boolean;
  readonly finalized: boolean;
  readonly getChartData: () => NativeChartResponse;
}): ResultChartViewModel {
  const xOptions = getChartXOptions(options.chartCapability, options.chartType);
  const yOptions = getChartYOptions(options.chartCapability);

  if (!options.chartCapability.available) {
    return {
      available: false,
      viewMode: 'grid',
      canInteract: false,
      selectedType: options.chartType,
      supportedTypes: [],
      xOptions,
      yOptions,
      xColumnIndex: options.chartXColumnIndex,
      yColumnIndex: options.chartYColumnIndex,
      truncated: false,
      categories: [],
      points: [],
      reason: options.chartCapability.reason,
      respectTheme: options.chartRespectTheme,
    };
  }

  if (!options.finalized) {
    return {
      available: true,
      viewMode: options.viewMode,
      canInteract: false,
      selectedType: options.chartType,
      supportedTypes: options.chartCapability.supportedTypes,
      xOptions,
      yOptions,
      xColumnIndex: options.chartXColumnIndex,
      yColumnIndex: options.chartYColumnIndex,
      truncated: false,
      categories: [],
      points: [],
      reason: 'Charts unlock after the result stream has finalized.',
      respectTheme: options.chartRespectTheme,
    };
  }

  if (options.chartXColumnIndex === undefined || options.chartYColumnIndex === undefined) {
    return {
      available: true,
      viewMode: options.viewMode,
      canInteract: true,
      selectedType: options.chartType,
      supportedTypes: options.chartCapability.supportedTypes,
      xOptions,
      yOptions,
      xColumnIndex: options.chartXColumnIndex,
      yColumnIndex: options.chartYColumnIndex,
      truncated: false,
      categories: [],
      points: [],
      reason: 'Choose both X and Y columns to render a chart.',
      respectTheme: options.chartRespectTheme,
    };
  }

  try {
    const chart = options.getChartData();
    return {
      available: true,
      viewMode: options.viewMode,
      canInteract: true,
      selectedType: options.chartType,
      supportedTypes: options.chartCapability.supportedTypes,
      xOptions,
      yOptions,
      xColumnIndex: options.chartXColumnIndex,
      yColumnIndex: options.chartYColumnIndex,
      source: chart.source,
      truncated: chart.truncated,
      categories: chart.categories,
      points: chart.points,
      respectTheme: options.chartRespectTheme,
    };
  } catch (error) {
    return {
      available: true,
      viewMode: options.viewMode,
      canInteract: true,
      selectedType: options.chartType,
      supportedTypes: options.chartCapability.supportedTypes,
      xOptions,
      yOptions,
      xColumnIndex: options.chartXColumnIndex,
      yColumnIndex: options.chartYColumnIndex,
      truncated: false,
      categories: [],
      points: [],
      reason: error instanceof Error ? error.message : 'Failed to prepare chart data.',
      respectTheme: options.chartRespectTheme,
    };
  }
}

export function createChartCacheKey(options: {
  readonly chartType: ResultChartType;
  readonly chartXColumnIndex?: number;
  readonly chartYColumnIndex?: number;
  readonly viewOptions?: unknown;
}): string {
  return JSON.stringify({
    chartType: options.chartType,
    xColumnIndex: options.chartXColumnIndex,
    yColumnIndex: options.chartYColumnIndex,
    options: options.viewOptions,
  });
}

export function toNativeChartType(chartType: ResultChartType): NativeChartType {
  return chartType as NativeChartType;
}

function getChartXOptions(
  chartCapability: ChartCapability,
  chartType: ResultChartType,
): readonly ChartColumnOption[] {
  if (chartType === 'scatter') {
    return chartCapability.xOptions.filter((option) => option.role === 'numeric');
  }

  return chartCapability.xOptions;
}

function getChartYOptions(chartCapability: ChartCapability): readonly ChartColumnOption[] {
  return chartCapability.yOptions;
}

function ensureScatterAxesDiffer(
  chartType: ResultChartType,
  chartXColumnIndex: number | undefined,
  chartYColumnIndex: number | undefined,
  yOptions: readonly ChartColumnOption[],
): number | undefined {
  if (chartType !== 'scatter' || chartXColumnIndex === undefined || chartXColumnIndex !== chartYColumnIndex) {
    return chartYColumnIndex;
  }

  return yOptions.find((option) => option.index !== chartXColumnIndex)?.index;
}
