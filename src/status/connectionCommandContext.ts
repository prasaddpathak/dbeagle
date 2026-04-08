import { commands, Disposable } from 'vscode';

import { CONTEXT_KEYS } from '../constants';
import { ConnectionManager } from '../managers/connectionManager';

export class ConnectionCommandContext implements Disposable {
  private readonly subscriptions: Disposable[];

  constructor(private readonly connectionManager: ConnectionManager) {
    this.subscriptions = [
      this.connectionManager.onDidChangeConnections(() => {
        void this.update();
      }),
    ];

    void this.update();
  }

  async update(): Promise<void> {
    const activeConnection = this.connectionManager.getActiveConnection();

    await commands.executeCommand('setContext', CONTEXT_KEYS.hasActiveConnection, !!activeConnection);
    await commands.executeCommand(
      'setContext',
      CONTEXT_KEYS.activeConnectionDriver,
      activeConnection?.driver ?? '',
    );
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }
}
