import { describe, expect, it } from 'vitest';

import { detectChartCapability } from '../src/results/charting';

describe('detectChartCapability', () => {
  it('prefers categorical plus numeric mappings for standard charts', () => {
    const capability = detectChartCapability(
      [
        { name: 'category', type: 'varchar' },
        { name: 'sales', type: 'double' },
        { name: 'created_at', type: 'timestamp' },
      ],
      'bar',
    );

    expect(capability.available).toBe(true);
    expect(capability.supportedTypes).toEqual(['bar', 'line', 'pie']);
    expect(capability.recommendedType).toBe('bar');
    expect(capability.recommendedXColumnIndex).toBe(0);
    expect(capability.recommendedYColumnIndex).toBe(1);
  });

  it('falls back to scatter for two numeric columns', () => {
    const capability = detectChartCapability(
      [
        { name: 'latency_ms', type: 'double' },
        { name: 'throughput', type: 'bigint' },
      ],
      'bar',
    );

    expect(capability.available).toBe(true);
    expect(capability.supportedTypes).toContain('scatter');
    expect(capability.recommendedType).toBe('scatter');
    expect(capability.recommendedXColumnIndex).toBe(0);
    expect(capability.recommendedYColumnIndex).toBe(1);
  });

  it('returns an explanatory reason when no numeric columns exist', () => {
    const capability = detectChartCapability(
      [
        { name: 'region', type: 'varchar' },
        { name: 'status', type: 'varchar' },
      ],
      'pie',
    );

    expect(capability.available).toBe(false);
    expect(capability.reason).toContain('numeric');
  });
});
