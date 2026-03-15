import type { ColumnMetadata } from '../drivers/interfaces';

export type ResultViewMode = 'grid' | 'chart';
export type ResultChartType = 'bar' | 'line' | 'pie' | 'scatter';
export type ChartColumnRole = 'numeric' | 'temporal' | 'categorical' | 'unknown';

export const RESULT_VIEW_MODES: readonly ResultViewMode[] = ['grid', 'chart'];
export const RESULT_CHART_TYPES: readonly ResultChartType[] = ['bar', 'line', 'pie', 'scatter'];

export interface ChartColumnOption {
  readonly index: number;
  readonly name: string;
  readonly type?: string;
  readonly role: ChartColumnRole;
}

export interface ChartCapability {
  readonly available: boolean;
  readonly supportedTypes: readonly ResultChartType[];
  readonly xOptions: readonly ChartColumnOption[];
  readonly yOptions: readonly ChartColumnOption[];
  readonly recommendedType?: ResultChartType;
  readonly recommendedXColumnIndex?: number;
  readonly recommendedYColumnIndex?: number;
  readonly reason?: string;
}

const numericTypePattern =
  /\b(tinyint|smallint|integer|int|bigint|real|double|decimal|numeric|float|number)\b/i;
const temporalTypePattern = /\b(date|time|timestamp)\b/i;
const complexTypePattern = /\b(array|map|row|json|variant|object)\b/i;

export function isResultViewMode(value: string): value is ResultViewMode {
  return RESULT_VIEW_MODES.includes(value as ResultViewMode);
}

export function isResultChartType(value: string): value is ResultChartType {
  return RESULT_CHART_TYPES.includes(value as ResultChartType);
}

export function detectChartCapability(
  columns: readonly ColumnMetadata[],
  preferredType: ResultChartType,
): ChartCapability {
  if (columns.length === 0) {
    return {
      available: false,
      supportedTypes: [],
      xOptions: [],
      yOptions: [],
      reason: 'Waiting for result columns before charting can be configured.',
    };
  }

  const options = columns.map((column, index) => ({
    index,
    name: column.name,
    type: column.type,
    role: detectColumnRole(column),
  }));

  const numericOptions = options.filter((column) => column.role === 'numeric');
  const labelOptions = options.filter(
    (column) => column.role === 'temporal' || column.role === 'categorical',
  );
  const fallbackXOptions = labelOptions.length > 0 ? labelOptions : numericOptions;

  const supportedTypes: ResultChartType[] = [];
  if (numericOptions.length >= 1 && fallbackXOptions.length >= 1) {
    supportedTypes.push('bar', 'line', 'pie');
  }
  if (numericOptions.length >= 2) {
    supportedTypes.push('scatter');
  }

  if (supportedTypes.length === 0) {
    return {
      available: false,
      supportedTypes,
      xOptions: fallbackXOptions,
      yOptions: numericOptions,
      reason: 'Charting needs at least one numeric column plus a chart-friendly X axis.',
    };
  }

  const recommendedType =
    labelOptions.length === 0 && numericOptions.length >= 2
      ? 'scatter'
      : supportedTypes.includes(preferredType)
        ? preferredType
        : labelOptions.length > 0
          ? 'bar'
          : 'scatter';

  const recommendedXColumnIndex =
    recommendedType === 'scatter'
      ? numericOptions[0]?.index
      : fallbackXOptions[0]?.index;
  const recommendedYColumnIndex =
    recommendedType === 'scatter'
      ? findDistinctNumericOptionIndex(numericOptions, recommendedXColumnIndex)
      : numericOptions.find((column) => column.index !== recommendedXColumnIndex)?.index ??
        numericOptions[0]?.index;

  return {
    available: true,
    supportedTypes,
    xOptions: options.filter((column) => column.role !== 'unknown'),
    yOptions: numericOptions,
    recommendedType,
    recommendedXColumnIndex,
    recommendedYColumnIndex,
  };
}

export function chartTypeSupportsYMapping(chartType: ResultChartType): boolean {
  return chartType === 'bar' || chartType === 'line' || chartType === 'pie' || chartType === 'scatter';
}

function detectColumnRole(column: ColumnMetadata): ChartColumnRole {
  const type = column.type?.trim();
  if (!type) {
    return 'unknown';
  }

  if (numericTypePattern.test(type)) {
    return 'numeric';
  }

  if (temporalTypePattern.test(type)) {
    return 'temporal';
  }

  if (complexTypePattern.test(type)) {
    return 'unknown';
  }

  return 'categorical';
}

function findDistinctNumericOptionIndex(
  numericOptions: readonly ChartColumnOption[],
  selectedIndex: number | undefined,
): number | undefined {
  const fallbackIndex = selectedIndex ?? -1;
  return numericOptions.find((column) => column.index !== fallbackIndex)?.index;
}
