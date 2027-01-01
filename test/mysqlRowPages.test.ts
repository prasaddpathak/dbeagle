import { EventEmitter } from 'node:events';

import type { Query } from 'mysql2';
import { describe, expect, it } from 'vitest';

import { MySqlRowPages } from '../src/drivers/mysql/rows';

/** Sends rows as mysql2 does: everything it has read, until the connection is paused. */
function source(rows: readonly (readonly unknown[])[], pageSize: number) {
  const query = new EventEmitter();
  let sent = 0;
  let paused = false;
  const pump = () => {
    while (!paused && sent <= rows.length) {
      const index = sent;
      sent += 1;
      if (index === rows.length) query.emit('end');
      else query.emit('result', [...rows[index]!]);
    }
  };
  const connection = {
    pause: () => { paused = true; },
    resume: () => { paused = false; pump(); },
  };
  const pages = new MySqlRowPages(query as unknown as Query, connection, pageSize, () => undefined);
  return { pages, pump, sent: () => sent };
}

async function readAll(pages: MySqlRowPages) {
  const sizes: number[] = [];
  const values: unknown[] = [];
  for (;;) {
    const page = await pages.take();
    sizes.push(page.rows.length);
    values.push(...page.rows.map((row) => row[0]));
    if (page.isLast) return { sizes, values };
  }
}

const wide = (count: number, length: number) =>
  Array.from({ length: count }, (_, index) => [index, 'x'.repeat(length)]);

describe('MySQL row pages', () => {
  it.each([1, 2, 3, 4, 7, 20])('ends a page by size and hands over all %i rows of 100 KB', async (count) => {
    const { pages, pump } = source(wide(count, 100 * 1024), 100);
    pump();
    const { sizes, values } = await readAll(pages);
    expect(values).toEqual(wide(count, 0).map((row) => row[0]));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(3);
  });

  it('holds only a few pages of wide rows while nothing takes them', async () => {
    const { pages, pump, sent } = source(wide(200, 100 * 1024), 100);
    pump();
    expect(sent()).toBeLessThanOrEqual(7);
    const { values } = await readAll(pages);
    expect(values).toHaveLength(200);
  });

  it('keeps full pages of narrow rows and pauses behind two of them', async () => {
    const { pages, pump, sent } = source(wide(1000, 10), 100);
    pump();
    expect(sent()).toBe(201);
    const { sizes } = await readAll(pages);
    expect(sizes).toEqual(Array.from({ length: 10 }, () => 100));
  });

  it('gives a row larger than a page its own page', async () => {
    const { pages, pump } = source(wide(3, 2 * 1024 * 1024), 100);
    pump();
    expect((await readAll(pages)).sizes).toEqual([1, 1, 1]);
  });

  it('answers an empty result with one empty last page', async () => {
    const { pages, pump } = source([], 100);
    pump();
    await expect(pages.take()).resolves.toEqual({ rows: [], isLast: true });
  });
});
