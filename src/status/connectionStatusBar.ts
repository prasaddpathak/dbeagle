import { Disposable, StatusBarAlignment, StatusBarItem, window } from 'vscode';

import { COMMANDS } from '../constants';
import { ConnectionManager } from '../managers/connectionManager';

export class ConnectionStatusBar implements Disposable {
  private readonly item: StatusBarItem = window.createStatusBarItem(StatusBarAlignment.Left, 100);

  constructor(private readonly connectionManager: ConnectionManager) {
    this.item.command = COMMANDS.connect;
    this.item.name = 'DBeagle Connection Status';
    this.item.show();

    this.update();
  }

  update(): void {
    const activeConnection = this.connectionManager.getActiveConnection();

    if (activeConnection) {
      const contextParts = [activeConnection.catalog, activeConnection.schema].filter(Boolean);
      const contextSuffix = contextParts.length > 0 ? ` • ${contextParts.join('.')}` : '';

      this.item.text = `$(plug) ${activeConnection.name}${contextSuffix}`;
      this.item.tooltip = `${activeConnection.host}:${activeConnection.port}\nClick to switch connections`;
      return;
    }

    this.item.text = '$(plug) DBeagle: Disconnected';
    this.item.tooltip = 'No active DBeagle connection\nClick to select a connection';
  }

  dispose(): void {
    this.item.dispose();
  }
}
