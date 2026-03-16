import { beforeEach, describe, expect, it, vi } from 'vitest';

const getMock = vi.fn();

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: getMock,
    })),
  },
}));

describe('getConfiguration', () => {
  beforeEach(() => {
    getMock.mockReset();
  });

  it('falls back to the extension defaults', async () => {
    getMock.mockImplementation((_key: string, defaultValue: unknown) => defaultValue);
    const { getConfiguration } = await import('../src/config');

    expect(getConfiguration()).toEqual({
      resultGridPageSize: 100,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      queryTimeoutSeconds: 300,
      executeOnSelection: true,
      blockMutations: true,
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });
  });

  it('reads explicit configuration values', async () => {
    const configuredValues = new Map<string, unknown>([
      ['resultGrid.pageSize', 50],
      ['resultGrid.maxRows', 5000],
      ['resultGrid.defaultView', 'chart'],
      ['resultGrid.detachPosition', 'active'],
      ['query.timeout', 30],
      ['query.executeOnSelection', false],
      ['query.blockMutations', false],
      ['chart.defaultType', 'line'],
      ['chart.respectTheme', false],
      ['performance.nativeThreads', 8],
    ]);
    getMock.mockImplementation((key: string, defaultValue: unknown) =>
      configuredValues.has(key) ? configuredValues.get(key) : defaultValue,
    );

    const { getConfiguration } = await import('../src/config');

    expect(getConfiguration()).toEqual({
      resultGridPageSize: 50,
      resultGridMaxRows: 5000,
      resultGridDefaultView: 'chart',
      resultGridDetachPosition: 'active',
      queryTimeoutSeconds: 30,
      executeOnSelection: false,
      blockMutations: false,
      chartDefaultType: 'line',
      chartRespectTheme: false,
      nativeThreads: 8,
    });
  });
});
