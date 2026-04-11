import { commands, Disposable, workspace } from 'vscode';

import { CONTEXT_KEYS } from '../constants';
import { BLOCK_MUTATIONS_CONFIGURATION_KEY, getConfiguration } from '../config';
import { ConnectionManager } from '../managers/connectionManager';

export class ConnectionCommandContext implements Disposable {
  private readonly subscriptions: Disposable[];

  constructor(private readonly connectionManager: ConnectionManager) {
    this.subscriptions = [
      this.connectionManager.onDidChangeConnections(() => {
        void this.update();
      }),
      workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(BLOCK_MUTATIONS_CONFIGURATION_KEY)) {
          void this.update();
        }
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
    await commands.executeCommand(
      'setContext',
      CONTEXT_KEYS.readOnlyModeEnabled,
      getConfiguration().blockMutations,
    );
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }
}
