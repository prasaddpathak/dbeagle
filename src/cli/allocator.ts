/**
 * macOS keeps large freed blocks in the footprint of the process that freed them unless its allocator
 * starts with this setting, so a server replaces itself once, keeping its process ID and stdio.
 * The CLI imports this first: restarting before the rest of the bundle has loaded costs far less.
 */
export function restartWithReturningAllocator(): void {
  if (process.platform !== 'darwin' || process.env.MallocLargeCache !== undefined) return;
  process.execve?.(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], { ...process.env, MallocLargeCache: '0' });
}

// `serve --stdio` and `mcp serve` stay running; other commands end before it matters.
if (require.main === module && process.argv.includes('serve')) restartWithReturningAllocator();
