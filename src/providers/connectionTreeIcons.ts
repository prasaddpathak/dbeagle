import { Uri } from 'vscode';

import type { ConnectionDriverId } from '../types/connections';

const CONNECTION_DRIVER_ICONS: Record<ConnectionDriverId, string> = {
  trino: 'trino.png',
  postgres: 'postgresql.png',
  mysql: 'mysql.png',
  mssql: 'mssql.png',
  vertica: 'vertica.png',
};

export function getConnectionDriverIcon(extensionUri: Uri, driverId: ConnectionDriverId): Uri {
  const fileName = CONNECTION_DRIVER_ICONS[driverId];
  if (!fileName) {
    throw new Error(`No connection tree icon is registered for driver '${driverId}'.`);
  }

  return Uri.joinPath(extensionUri, 'resources', 'icons', 'drivers', fileName);
}
