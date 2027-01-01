import { afterEach, describe, expect, it, vi } from 'vitest';

import { restartWithReturningAllocator } from '../src/cli/allocator';

describe('the allocator restart', () => {
  const platform = process.platform;
  const execve = process.execve;
  const setting = process.env.MallocLargeCache;
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    process.execve = execve;
    if (setting === undefined) delete process.env.MallocLargeCache; else process.env.MallocLargeCache = setting;
  });
  const restart = (os: string, value?: string) => {
    const replaced = vi.fn();
    Object.defineProperty(process, 'platform', { value: os });
    process.execve = replaced as unknown as typeof process.execve;
    if (value === undefined) delete process.env.MallocLargeCache; else process.env.MallocLargeCache = value;
    restartWithReturningAllocator();
    return replaced;
  };

  it('runs the same command again with the setting, once, on macOS only', () => {
    expect(restart('darwin')).toHaveBeenCalledWith(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
      expect.objectContaining({ MallocLargeCache: '0' }));
    expect(restart('darwin', '0')).not.toHaveBeenCalled();
    expect(restart('linux')).not.toHaveBeenCalled();
  });
});
