import * as path from 'node:path';

import { Uri } from 'vscode';

import type { ConnectionDriverId } from '../types/connections';

function createConnectionDriverIcon(driverId: ConnectionDriverId): Uri {
  return Uri.file(path.join(__dirname, `../resources/icons/drivers/${driverId}.png`));
}

const CONNECTION_DRIVER_ICONS: Record<ConnectionDriverId, Uri> = {
  trino: createConnectionDriverIcon('trino'),
};

export function getConnectionDriverIcon(driverId: ConnectionDriverId): Uri {
  return CONNECTION_DRIVER_ICONS[driverId];
}
