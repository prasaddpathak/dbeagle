export function truncateResultPreview(value: string, maxLength: number): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength - 3)}...` : compact;
}

export function formatResultDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) {
    return 'unknown time';
  }

  if (milliseconds < 1000) {
    return `${milliseconds}ms`;
  }

  return `${(milliseconds / 1000).toFixed(2)}s`;
}

export function buildCompletionStatusMessage(options: {
  readonly executionTimeMs?: number;
  readonly materializedRows: number;
  readonly truncated: boolean;
}): string {
  const duration = formatResultDuration(options.executionTimeMs);
  if (options.truncated) {
    return `Query complete with truncation. Streamed ${options.materializedRows} row${options.materializedRows === 1 ? '' : 's'} in ${duration}.`;
  }

  return `Query complete. Streamed ${options.materializedRows} row${options.materializedRows === 1 ? '' : 's'} in ${duration}.`;
}
