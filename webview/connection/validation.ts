import type {
  ConnectionFormPasswordMode,
  ConnectionFormValues,
} from '../../src/connectionForm/protocol';
import type { FieldErrors } from './state';

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function isNonNegativeInteger(value: string): boolean {
  return /^\d+$/u.test(value.trim());
}

function hasHostScheme(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

function validateRecordBlock(value: string, label: string): string | undefined {
  const invalidLine = value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.includes('='));

  return invalidLine ? `${label} entries must use key=value format.` : undefined;
}

export function isPasswordMode(value: string): value is ConnectionFormPasswordMode {
  return value === 'preserve' || value === 'set' || value === 'clear';
}

export function validateForm(form: ConnectionFormValues): FieldErrors {
  const errors: FieldErrors = {};

  if (form.name.trim().length === 0) {
    errors.name = 'A connection name is required.';
  }

  if (form.host.trim().length === 0) {
    errors.host = 'A host is required.';
  } else if (hasHostScheme(form.host)) {
    errors.host = 'Enter a host name without http:// or https://.';
  }

  if (!isNonNegativeInteger(form.port)) {
    errors.port = 'Enter a numeric port.';
  } else {
    const port = Number(form.port.trim());
    if (port < 1 || port > 65535) {
      errors.port = 'Enter a port between 1 and 65535.';
    }
  }

  if (form.passwordMode === 'set' && form.password.trim().length === 0) {
    errors.password = 'Enter a password or choose a different password option.';
  }

  if (form.timeoutSeconds.trim().length > 0 && !isNonNegativeInteger(form.timeoutSeconds)) {
    errors.timeoutSeconds = 'Timeout must be a whole number of seconds.';
  }

  if (form.maxPoolSize.trim().length > 0) {
    if (!isNonNegativeInteger(form.maxPoolSize)) {
      errors.maxPoolSize = 'Max pooled connections must be a whole number.';
    } else if (Number(form.maxPoolSize.trim()) < 1) {
      errors.maxPoolSize = 'Max pooled connections must be at least 1.';
    }
  }

  const headersError = validateRecordBlock(form.headers, 'Header');
  if (headersError) {
    errors.headers = headersError;
  }

  const propertiesError = validateRecordBlock(form.properties, 'Session property');
  if (propertiesError) {
    errors.properties = propertiesError;
  }

  return errors;
}
