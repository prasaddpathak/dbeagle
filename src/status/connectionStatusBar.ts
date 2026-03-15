import { Disposable, StatusBarAlignment, StatusBarItem, window } from 'vscode';

import { COMMANDS } from '../constants';
import { ConnectionManager } from '../managers/connectionManager';

export class ConnectionStatusBar implements Disposable {
  private readonly item: StatusBarItem = window.createStatusBarItem(StatusBarAlignment.Left, 100);

  constructor(private readonly connectionManager: ConnectionManager) {
    this.item.command = COMMANDS.focusConnections;
    this.item.name = 'DBeagle Connection Status';
    this.item.show();

    this.update();
  }

  update(): void {
    const activeConnection = this.connectionManager.getActiveConnection();

    if (activeConnection) {
      this.item.text = `$(plug) ${activeConnection.name}`;
      this.item.tooltip = `${activeConnection.host}:${activeConnection.port}`;
      return;
    }

    this.item.text = '$(plug) DBeagle: Disconnected';
    this.item.tooltip = 'No active DBeagle connection';
  }

  dispose(): void {
    this.item.dispose();
  }
}
