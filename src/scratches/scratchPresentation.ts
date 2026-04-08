import type { ScratchEntry } from './scratchService';

export function compareScratchEntries(left: ScratchEntry, right: ScratchEntry): number {
  const leftOpenedAt = parseTimestamp(left.lastOpenedAt);
  const rightOpenedAt = parseTimestamp(right.lastOpenedAt);
  if (leftOpenedAt !== rightOpenedAt) {
    return rightOpenedAt - leftOpenedAt;
  }

  const leftModifiedAt = parseTimestamp(left.modifiedAt);
  const rightModifiedAt = parseTimestamp(right.modifiedAt);
  if (leftModifiedAt !== rightModifiedAt) {
    return rightModifiedAt - leftModifiedAt;
  }

  return left.fileName.localeCompare(right.fileName);
}

export function formatScratchTimestamp(value: string | undefined): string {
  const date = value ? new Date(value) : undefined;
  if (!date || Number.isNaN(date.getTime())) {
    return 'unknown';
  }

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function describeScratchActivity(entry: Pick<ScratchEntry, 'lastOpenedAt' | 'modifiedAt'>): string {
  if (entry.lastOpenedAt) {
    return `Opened ${formatScratchTimestamp(entry.lastOpenedAt)}`;
  }

  return `Modified ${formatScratchTimestamp(entry.modifiedAt)}`;
}

function pad(value: number): string {
  return value.toString().padStart(2, '0');
}

function parseTimestamp(value: string | undefined): number {
  if (!value) {
    return 0;
  }

  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}
