import { workspace } from 'vscode';

import { EXTENSION_PREFIX } from './constants';
import { DEFAULT_RESULT_PAGE_SIZE } from './results/pageSizing';

export interface DBeagleConfiguration {
  readonly resultGridPageSize: number;
  readonly resultGridMaxRows: number;
  readonly resultGridDefaultView: 'grid' | 'chart';
  readonly resultGridDetachPosition: 'beside' | 'active';
  readonly queryTimeoutSeconds: number;
  readonly executeOnSelection: boolean;
  readonly blockMutations: boolean;
  readonly cacheTtlSeconds: number;
  readonly completionEnabled: boolean;
  readonly keywordCompletionEnabled: boolean;
  readonly chartDefaultType: 'bar' | 'line' | 'pie' | 'scatter';
  readonly chartRespectTheme: boolean;
  readonly nativeThreads: number;
}

export function getConfiguration(): DBeagleConfiguration {
  const config = workspace.getConfiguration(EXTENSION_PREFIX);

  return {
    resultGridPageSize: config.get<number>('resultGrid.pageSize', DEFAULT_RESULT_PAGE_SIZE),
    resultGridMaxRows: config.get<number>('resultGrid.maxRows', 100000),
    resultGridDefaultView: config.get<'grid' | 'chart'>('resultGrid.defaultView', 'grid'),
    resultGridDetachPosition: config.get<'beside' | 'active'>('resultGrid.detachPosition', 'beside'),
    queryTimeoutSeconds: config.get<number>('query.timeout', 300),
    executeOnSelection: config.get<boolean>('query.executeOnSelection', true),
    blockMutations: config.get<boolean>('query.blockMutations', true),
    cacheTtlSeconds: config.get<number>('cache.ttl', 300),
    completionEnabled: config.get<boolean>('completion.enabled', true),
    keywordCompletionEnabled: config.get<boolean>('completion.keywords', true),
    chartDefaultType: config.get<'bar' | 'line' | 'pie' | 'scatter'>('chart.defaultType', 'bar'),
    chartRespectTheme: config.get<boolean>('chart.respectTheme', true),
    nativeThreads: config.get<number>('performance.nativeThreads', 0),
  };
}
