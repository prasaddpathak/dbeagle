import { getDriverSqlDialect, resolveSqlDialectForLanguageId } from '../drivers/descriptors';
import type { ConnectionDriverId } from '../types/connections';
import type { SqlDialect } from './types';

interface SqlDialectResolutionInput {
  readonly languageId: string;
  readonly activeConnectionDriverId?: ConnectionDriverId;
}

export function resolveSqlDialectForEditorContext({
  languageId,
  activeConnectionDriverId,
}: SqlDialectResolutionInput): SqlDialect {
  if (activeConnectionDriverId) {
    return getDriverSqlDialect(activeConnectionDriverId);
  }

  return resolveSqlDialectForLanguageId(languageId);
}
