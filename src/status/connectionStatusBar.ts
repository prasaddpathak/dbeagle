import { Disposable, StatusBarAlignment, StatusBarItem, window } from 'vscode';

import { COMMANDS } from '../constants';
import { ConnectionManager } from '../managers/connectionManager';
import { QueryExecutionManager } from '../query/executionManager';
import {
  getConnectionCatalog,
  getConnectionNetworkLocation,
  getConnectionSchema,
} from '../types/connections';

function formatExecutionLabel(state: ReturnType<QueryExecutionManager['getExecutionState']>): string | undefined {
  if (state.activeExecutionCount === 0) {
    return undefined;
  }

  if (state.activeExecutionCount > 1) {
    return `Running ${state.activeExecutionCount} queries`;
  }

  return state.activeStatementCount === 1 ? 'Running query' : `Running ${state.activeStatementCount} statements`;
}

export class ConnectionStatusBar implements Disposable {
  private readonly item: StatusBarItem = window.createStatusBarItem(StatusBarAlignment.Left, 100);
  private readonly subscriptions: Disposable[];

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly queryExecutionManager: QueryExecutionManager,
  ) {
    this.item.command = COMMANDS.connect;
    this.item.name = 'DBeagle Connection Status';
    this.item.show();
    this.subscriptions = [
      this.connectionManager.onDidChangeConnections(() => {
        this.update();
      }),
      this.queryExecutionManager.onDidChangeExecutionState(() => {
        this.update();
      }),
    ];

    this.update();
  }

  update(): void {
    const activeConnection = this.connectionManager.getActiveConnection();
    const executionState = this.queryExecutionManager.getExecutionState();
    const executionLabel = formatExecutionLabel(executionState);

    if (activeConnection) {
      const contextParts = [getConnectionCatalog(activeConnection), getConnectionSchema(activeConnection)].filter(Boolean);
      const contextSuffix = contextParts.length > 0 ? ` • ${contextParts.join('.')}` : '';
      const executionSuffix = executionLabel ? ` • ${executionLabel}` : '';
      const tooltipLines = [getConnectionNetworkLocation(activeConnection) ?? activeConnection.name];

      if (contextParts.length > 0) {
        tooltipLines.push(`Current context: ${contextParts.join('.')}`);
      }

      if (executionLabel) {
        const connectionNamesText = executionState.connectionNames.join(', ');
        tooltipLines.push(
          connectionNamesText.length > 0 ? `${executionLabel} on ${connectionNamesText}` : executionLabel,
        );
      }

      tooltipLines.push('Click to switch connections');

      this.item.text = `${executionLabel ? '$(sync~spin)' : '$(plug)'} ${activeConnection.name}${contextSuffix}${executionSuffix}`;
      this.item.tooltip = tooltipLines.join('\n');
      return;
    }

    if (executionLabel) {
      const connectionNamesText = executionState.connectionNames.join(', ');
      this.item.text = `$(sync~spin) DBeagle: ${executionLabel}`;
      this.item.tooltip =
        `${connectionNamesText.length > 0 ? `${executionLabel} on ${connectionNamesText}` : executionLabel}\n` +
        'Click to select a connection';
      return;
    }

    this.item.text = '$(plug) DBeagle: Disconnected';
    this.item.tooltip = 'No active DBeagle connection\nClick to select a connection';
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }

    this.item.dispose();
  }
}
