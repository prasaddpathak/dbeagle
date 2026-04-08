import { ThemeIcon, Uri } from 'vscode';

import type { ConnectionDriverId } from '../types/connections';

const CONNECTION_DRIVER_ICONS: Record<ConnectionDriverId, string | ThemeIcon> = {
  trino: 'trino.png',
  postgres: new ThemeIcon('database'),
  mysql: new ThemeIcon('database'),
  mssql: new ThemeIcon('database'),
  vertica: new ThemeIcon('database'),
};

export function getConnectionDriverIcon(extensionUri: Uri, driverId: ConnectionDriverId): Uri | ThemeIcon {
  const fileName = CONNECTION_DRIVER_ICONS[driverId];
  if (!fileName) {
    throw new Error(`No connection tree icon is registered for driver '${driverId}'.`);
  }

  if (fileName instanceof ThemeIcon) {
    return fileName;
  }

  return Uri.joinPath(extensionUri, 'resources', 'icons', 'drivers', fileName);
}
