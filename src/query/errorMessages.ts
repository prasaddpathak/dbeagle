export function getErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string') {
    const message = error.trim();
    if (message.length > 0) {
      return message;
    }
  }

  if (error && typeof error === 'object') {
    const candidate = error as { readonly message?: unknown };
    if (typeof candidate.message === 'string') {
      const message = candidate.message.trim();
      if (message.length > 0) {
        return message;
      }
    }
  }

  return fallback;
}
