import { isResultChartType } from '../../src/results/charting';
import { renderChartCard } from './renderChart';
import { renderEmpty, renderResultsBar } from './renderChrome';
import { renderGridCard } from './renderGrid';
import type { ResultsRenderOptions } from './renderTypes';
import { renderStyles as renderSharedStyles } from './styles';
import type { ExtensionStateMessage, ResultSessionViewModel } from './types';

function renderSession(
  session: ResultSessionViewModel,
  mainView: boolean,
  options: ResultsRenderOptions,
): string {
  return `
    ${renderSharedStyles()}
    <section class="shell">
      ${renderResultsBar(session, mainView, options)}
      ${session.chart.viewMode === 'chart' ? renderChartCard(session) : renderGridCard(session)}
    </section>
  `;
}

export function renderResultsView(
  state: ExtensionStateMessage,
  options: ResultsRenderOptions,
): string {
  return state.session
    ? renderSession(state.session, state.mainView, options)
    : renderEmpty(state.mainView, renderSharedStyles());
}

export { isResultChartType };
