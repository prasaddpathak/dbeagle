import {
  RESULT_CHART_TYPES,
  type ChartColumnOption,
} from '../../src/results/charting';
import { escapeHtml } from './formatting';
import type { ResultSessionViewModel } from './types';

export function renderChartCard(session: ResultSessionViewModel): string {
  const chart = session.chart;
  const chartSummary =
    chart.source === 'aggregated'
      ? `${chart.categories.length} aggregated group${chart.categories.length === 1 ? '' : 's'}`
      : `${chart.points.length} sampled point${chart.points.length === 1 ? '' : 's'}`;

  return `
    <section class="chart-shell">
      <div class="toolbar">
        <div class="grow statusline">
          ${renderChartTypeToggle(session)}
          <span class="dim">${chart.truncated ? `${chartSummary} (bounded for readability)` : chartSummary}</span>
        </div>
      </div>
      <div class="chart-shell">
        <div class="toolbar chart-controls">
          <div class="chart-field">
            <label for="chart-x-column">X Axis</label>
            <select id="chart-x-column" ${chart.canInteract ? '' : 'disabled'}>
              ${chart.xOptions.map((option) => renderChartOption(option, chart.xColumnIndex)).join('')}
            </select>
          </div>
          <div class="chart-field">
            <label for="chart-y-column">Y Axis</label>
            <select id="chart-y-column" ${chart.canInteract ? '' : 'disabled'}>
              ${chart.yOptions.map((option) => renderChartOption(option, chart.yColumnIndex)).join('')}
            </select>
          </div>
          <div class="chart-field">
            <label>Source</label>
            <span class="dim">${chart.source ?? 'Waiting for final result set'}</span>
          </div>
        </div>
        ${
          chart.reason
            ? `
              <div class="chart-empty">
                <div>
                  <h1>Chart unavailable</h1>
                  <p>${escapeHtml(chart.reason)}</p>
                </div>
              </div>
            `
            : `
              <div class="chart-stage">
                <canvas id="result-chart" class="chart-canvas" aria-label="Result chart"></canvas>
              </div>
            `
        }
      </div>
    </section>
  `;
}

function renderChartTypeToggle(session: ResultSessionViewModel): string {
  return `
    <div class="segmented" role="tablist" aria-label="Chart type">
      ${RESULT_CHART_TYPES
        .map(
          (chartType) => `
            <button
              class="${session.chart.selectedType === chartType ? 'active' : ''}"
              data-chart-type="${chartType}"
              ${session.chart.supportedTypes.includes(chartType) && session.chart.canInteract ? '' : 'disabled'}
            >
              ${chartType}
            </button>
          `,
        )
        .join('')}
    </div>
  `;
}

function renderChartOption(option: ChartColumnOption, selectedIndex: number | undefined): string {
  return `
    <option value="${option.index}" ${selectedIndex === option.index ? 'selected' : ''}>
      ${escapeHtml(option.name)}${option.type ? ` (${escapeHtml(option.type)})` : ''}
    </option>
  `;
}
