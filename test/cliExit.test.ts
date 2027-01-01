import { Writable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { exitOnceFlushed } from '../src/cli';

describe('exitOnceFlushed', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('waits for a slow reader before exiting', () => {
    vi.useFakeTimers();
    const taken: string[] = [];
    let take: (() => void) | undefined;
    const slow = new Writable({
      write(chunk, _encoding, done) { take = () => { taken.push(String(chunk)); done(); }; },
    });
    const exit = vi.fn();

    slow.write('last rows');
    exitOnceFlushed(slow, exit);
    vi.advanceTimersByTime(60_000);
    expect(exit).not.toHaveBeenCalled();

    vi.useRealTimers();
    take?.();
    expect(taken).toEqual(['last rows']);
  });

  it('exits after the output was taken', async () => {
    const exit = vi.fn();
    const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
    exitOnceFlushed(output, exit);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce(), { timeout: 2_000 });
  });
});
