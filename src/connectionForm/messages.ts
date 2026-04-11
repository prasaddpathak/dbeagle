import type {
  ConnectionFormAction,
  ConnectionFormInboundMessage,
  ConnectionFormValues,
} from './protocol';
import { isConnectionDriverId } from '../types/connections';

const CONNECTION_FORM_ACTIONS: ReadonlySet<ConnectionFormAction> = new Set([
  'test',
  'save',
  'saveAndConnect',
]);

export function isConnectionFormAction(value: string): value is ConnectionFormAction {
  return CONNECTION_FORM_ACTIONS.has(value as ConnectionFormAction);
}

function isConnectionFormValues(value: unknown): value is ConnectionFormValues {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === 'string' &&
    (candidate.driver === '' || isConnectionDriverId(candidate.driver)) &&
    typeof candidate.host === 'string' &&
    typeof candidate.port === 'string' &&
    typeof candidate.catalog === 'string' &&
    typeof candidate.schema === 'string' &&
    typeof candidate.user === 'string' &&
    typeof candidate.password === 'string' &&
    (candidate.passwordMode === 'preserve' || candidate.passwordMode === 'set' || candidate.passwordMode === 'clear') &&
    typeof candidate.ssl === 'boolean' &&
    typeof candidate.verifyServerCertificate === 'boolean' &&
    typeof candidate.headers === 'string' &&
    typeof candidate.properties === 'string' &&
    typeof candidate.timeoutSeconds === 'string' &&
    typeof candidate.trustServerCertificate === 'boolean' &&
    typeof candidate.maxPoolSize === 'string'
  );
}

export function isConnectionFormInboundMessage(value: unknown): value is ConnectionFormInboundMessage {
  if (!value || typeof value !== 'object' || !('type' in value)) {
    return false;
  }

  const candidate = value as {
    readonly type?: unknown;
    readonly action?: unknown;
    readonly form?: unknown;
  };
  if (candidate.type === 'ready') {
    return true;
  }

  return (
    candidate.type === 'runAction' &&
    typeof candidate.action === 'string' &&
    isConnectionFormAction(candidate.action) &&
    isConnectionFormValues(candidate.form)
  );
}
