import { describe, expect, it } from 'vitest';

import { UnsupportedDriver } from '../src/drivers/unsupportedDriver';

describe('UnsupportedDriver', () => {
  it('fails loudly from SQL helper methods too', () => {
    const driver = new UnsupportedDriver('postgres');

    expect(() => driver.buildLimitedSql('SELECT 1', 1)).toThrow(
      'PostgreSQL support is not implemented yet in this build.',
    );
    expect(() =>
      driver.buildTablePreviewSql(
        {
          catalog: 'warehouse',
          schema: 'analytics',
          table: 'orders',
        },
        100,
      ),
    ).toThrow('PostgreSQL support is not implemented yet in this build.');
  });
});
