export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderIcon(
  name:
    | 'success'
    | 'failed'
    | 'cancelled'
    | 'streaming'
    | 'grid'
    | 'chart'
    | 'play'
    | 'connection'
    | 'copy'
    | 'download'
    | 'cancel'
    | 'detach'
    | 'csv'
    | 'json'
    | 'png'
    | 'chevron'
    | 'chevronLeft'
    | 'chevronRight'
    | 'info',
): string {
  switch (name) {
    case 'success':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 4.6 6.6 11.2 2.8 7.4l1-1 2.8 2.8 5.6-5.6z" fill="currentColor"/></svg>';
    case 'failed':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.3 3.3 3.7 3.7 3.7-3.7 1 1L9 8l3.7 3.7-1 1L8 9 4.3 12.7l-1-1L7 8 3.3 4.3z" fill="currentColor"/></svg>';
    case 'cancelled':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8a5 5 0 1 0 10 0A5 5 0 0 0 3 8Zm1.2 0a3.8 3.8 0 0 1 6.2-2.9l-5.1 5.1A3.8 3.8 0 0 1 4.2 8Zm6.5 2.9 5.1-5.1A3.8 3.8 0 0 1 10.7 10.9Z" transform="translate(-1)" fill="currentColor"/></svg>';
    case 'streaming':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="currentColor"/></svg>';
    case 'grid':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 2h13v11h-13Zm1 1v2h11V3Zm0 3v2h3V6Zm4 0v2h3V6Zm4 0v2h3V6Zm-8 3v3h3V9Zm4 0v3h3V9Zm4 0v3h3V9Z" fill="currentColor"/></svg>';
    case 'chart':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 13h12v1H1V2h1Zm2-1H3V7h1Zm4 0H6V4h2Zm4 0h-2V6h2Z" fill="currentColor"/></svg>';
    case 'play':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3.5v9l8-4.5Z" fill="currentColor"/></svg>';
    case 'connection':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 2a2.5 2.5 0 0 0-2.45 2H2v2h2.05A2.5 2.5 0 1 0 6.5 2Zm0 1.2a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6ZM9.5 8a2.5 2.5 0 0 0-2.45 2H2v2h5.05A2.5 2.5 0 1 0 9.5 8Zm0 1.2a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6ZM10 5h4v1.2h-4Zm2 5h2v1.2h-2Z" fill="currentColor"/></svg>';
    case 'copy':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 2h7v9H5Zm1 1v7h5V3ZM3 5h1v8h7v1H3Z" fill="currentColor"/></svg>';
    case 'download':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7 2h2v6h2.5L8 11.5 4.5 8H7Zm-4 10h10v2H3Z" fill="currentColor"/></svg>';
    case 'cancel':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3h10v10H3Zm1 1v8h8V4Z" fill="currentColor"/></svg>';
    case 'detach':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h7v1H3v8h8V7h1v6H2Zm7-1h5v5h-1V3.7L8.4 8.3 7.7 7.6 12.3 3H9Z" fill="currentColor"/></svg>';
    case 'csv':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h12v10H2Zm1 1v8h10V4Zm1 2h2v1H4Zm0 2h2v1H4Zm0 2h2v1H4Zm3-4h5v1H7Zm0 2h5v1H7Zm0 2h5v1H7Z" fill="currentColor"/></svg>';
    case 'json':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3H5C4.4 3 4 3.4 4 4v2c0 .6-.4 1-1 1v2c.6 0 1 .4 1 1v2c0 .6.4 1 1 1h1v-1H5V9.5C5 8.7 4.7 8.2 4.2 8c.5-.2.8-.7.8-1.5V4h1Zm4 0v1h1v2.5c0 .8.3 1.3.8 1.5-.5.2-.8.7-.8 1.5V12h-1v1h1c.6 0 1-.4 1-1v-2c0-.6.4-1 1-1V7c-.6 0-1-.4-1-1V4c0-.6-.4-1-1-1Z" fill="currentColor"/></svg>';
    case 'png':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2h7l3 3v9H3Zm1 1v10h8V6H9V3Zm5 0v2h2Z" fill="currentColor"/></svg>';
    case 'chevron':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m5.5 6 2.5 2.5L10.5 6l1 1L8 10.5 4.5 7z" fill="currentColor"/></svg>';
    case 'chevronLeft':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.8 3.8 5.6 8l4.2 4.2-1 1L3.6 8l5.2-5.2Z" fill="currentColor"/></svg>';
    case 'chevronRight':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6.2 3.8 1-1L12.4 8l-5.2 5.2-1-1L10.4 8Z" fill="currentColor"/></svg>';
    case 'info':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2a6 6 0 1 0 6 6A6 6 0 0 0 8 2Zm0 2.2a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Zm1 7.6H7V7h2Z" fill="currentColor"/></svg>';
  }
}

export function formatValue(value: unknown): string {
  if (value === null) {
    return 'NULL';
  }

  if (value === undefined) {
    return '';
  }

  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '[Object]';
    }
  }

  return String(value);
}

export function formatDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) {
    return '';
  }

  if (milliseconds < 1000) {
    return `${milliseconds}ms`;
  }

  return `${(milliseconds / 1000).toFixed(2)}s`;
}

export function formatCount(value: number): string {
  return new Intl.NumberFormat().format(value);
}

export function renderTypeGlyph(type: string | undefined): string {
  const normalized = (type ?? '').toLowerCase();

  if (normalized.includes('timestamp')) {
    return '<span class="type-glyph" title="timestamp"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2a6 6 0 1 0 6 6A6 6 0 0 0 8 2Zm0 1.2A4.8 4.8 0 1 1 3.2 8 4.8 4.8 0 0 1 8 3.2Zm-.6 1.6h1.2v3l2 1.2-.6 1-2.6-1.5Z" fill="currentColor"/></svg></span>';
  }

  if (normalized === 'date') {
    return '<span class="type-glyph" title="date"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2h1v2H4Zm7 0h1v2h-1ZM2 4h12v10H2Zm1 2v7h10V6Z" fill="currentColor"/></svg></span>';
  }

  if (
    normalized.includes('double') ||
    normalized.includes('real') ||
    normalized.includes('float') ||
    normalized.includes('decimal')
  ) {
    return `<span class="type-glyph type-text" title="${escapeHtml(type ?? 'number')}">1.23</span>`;
  }

  if (
    normalized.includes('int') ||
    normalized.includes('bigint') ||
    normalized.includes('smallint') ||
    normalized.includes('tinyint')
  ) {
    return `<span class="type-glyph type-text" title="${escapeHtml(type ?? 'integer')}">#</span>`;
  }

  if (normalized.includes('char') || normalized.includes('string') || normalized.includes('varchar')) {
    return `<span class="type-glyph type-text" title="${escapeHtml(type ?? 'text')}">abc</span>`;
  }

  if (normalized.includes('bool')) {
    return `<span class="type-glyph type-text" title="${escapeHtml(type ?? 'boolean')}">T/F</span>`;
  }

  if (normalized.includes('json')) {
    return `<span class="type-glyph type-text" title="${escapeHtml(type ?? 'json')}">{ }</span>`;
  }

  return `<span class="type-glyph type-text" title="${escapeHtml(type ?? 'unknown')}">•</span>`;
}

export function highlightMatch(value: string, query: string): string {
  if (query.trim().length === 0) {
    return escapeHtml(value);
  }

  const haystack = value.toLowerCase();
  const needle = query.toLowerCase();
  const index = haystack.indexOf(needle);
  if (index < 0) {
    return escapeHtml(value);
  }

  const before = escapeHtml(value.slice(0, index));
  const match = escapeHtml(value.slice(index, index + query.length));
  const after = escapeHtml(value.slice(index + query.length));
  return `${before}<mark>${match}</mark>${after}`;
}
