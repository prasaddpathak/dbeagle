import type { ChartConstructor, ChartInstance, ResultSessionViewModel } from './types';

let chartJsModulePromise: Promise<{ default: ChartConstructor }> | undefined;
let chartInstance: ChartInstance | undefined;

export function destroyChart(): void {
  chartInstance?.destroy();
  chartInstance = undefined;
}

export function exportCurrentChartPng(): string | undefined {
  return chartInstance?.toBase64Image('image/png', 1);
}

function loadChartJs(): Promise<{ default: ChartConstructor }> {
  chartJsModulePromise ??= import('chart.js/auto') as Promise<{ default: ChartConstructor }>;
  return chartJsModulePromise;
}

function resolveChartPalette(respectTheme: boolean): {
  readonly accent: string;
  readonly foreground: string;
  readonly grid: string;
  readonly fills: readonly string[];
} {
  const styles = getComputedStyle(document.body);
  const accent = respectTheme
    ? styles.getPropertyValue('--vscode-textLink-foreground').trim() || '#d97706'
    : '#c2410c';
  const foreground = respectTheme
    ? styles.getPropertyValue('--vscode-foreground').trim() || '#f8fafc'
    : '#f5f5f4';
  const grid = respectTheme
    ? styles.getPropertyValue('--vscode-panel-border').trim() || 'rgba(148, 163, 184, 0.25)'
    : 'rgba(250, 204, 21, 0.22)';

  return {
    accent,
    foreground,
    grid,
    fills: respectTheme
      ? [
          accent,
          '#0f766e',
          '#2563eb',
          '#dc2626',
          '#7c3aed',
          '#ea580c',
          '#0891b2',
          '#65a30d',
        ]
      : ['#c2410c', '#0f766e', '#0369a1', '#b91c1c', '#4338ca', '#9a3412', '#15803d', '#be123c'],
  };
}

export async function renderChartCanvas(
  root: HTMLElement | null,
  session: Pick<ResultSessionViewModel, 'chart'> | undefined,
): Promise<void> {
  if (!root || !session || session.chart.viewMode !== 'chart' || session.chart.reason) {
    destroyChart();
    return;
  }

  const canvas = root.querySelector<HTMLCanvasElement>('#result-chart');
  if (!canvas) {
    destroyChart();
    return;
  }

  destroyChart();
  const { default: ChartCtor } = await loadChartJs();

  const palette = resolveChartPalette(session.chart.respectTheme);
  const xLabel =
    session.chart.xOptions.find((option) => option.index === session.chart.xColumnIndex)?.name ?? 'X Axis';
  const yLabel =
    session.chart.yOptions.find((option) => option.index === session.chart.yColumnIndex)?.name ?? 'Y Axis';

  if (session.chart.selectedType === 'scatter') {
    chartInstance = new ChartCtor(canvas, {
      type: 'scatter',
      data: {
        datasets: [
          {
            label: `${xLabel} vs ${yLabel}`,
            data: session.chart.points.map((point) => ({ x: point.x, y: point.y })),
            pointRadius: 4,
            backgroundColor: palette.accent,
            borderColor: palette.accent,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            labels: { color: palette.foreground },
          },
        },
        scales: {
          x: {
            ticks: { color: palette.foreground },
            grid: { color: palette.grid },
            title: { display: true, text: xLabel, color: palette.foreground },
          },
          y: {
            ticks: { color: palette.foreground },
            grid: { color: palette.grid },
            title: { display: true, text: yLabel, color: palette.foreground },
          },
        },
      },
    });
    return;
  }

  const commonData = {
    labels: session.chart.categories.map((datum) => datum.label),
    datasets: [
      {
        label: yLabel,
        data: session.chart.categories.map((datum) => datum.value),
        borderColor: palette.accent,
        backgroundColor:
          session.chart.selectedType === 'pie'
            ? palette.fills
            : palette.accent,
        pointBackgroundColor: palette.accent,
        tension: 0.24,
      },
    ],
  };

  chartInstance = new ChartCtor(canvas, {
    type: session.chart.selectedType,
    data: commonData,
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          labels: { color: palette.foreground },
        },
      },
      scales:
        session.chart.selectedType === 'pie'
          ? undefined
          : {
              x: {
                ticks: { color: palette.foreground },
                grid: { color: palette.grid },
                title: { display: true, text: xLabel, color: palette.foreground },
              },
              y: {
                ticks: { color: palette.foreground },
                grid: { color: palette.grid },
                title: { display: true, text: yLabel, color: palette.foreground },
              },
            },
    },
  });
}
