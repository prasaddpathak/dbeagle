import type { Disposable } from 'vscode';

import type { ConnectionFormManager } from '../connectionForm/connectionFormManager';
import type { ConnectionManager } from '../managers/connectionManager';
import type { DriverManager } from '../managers/driverManager';
import type { ConnectionTreeProvider } from '../providers/connectionTreeProvider';
import type { QueryExecutionManager } from '../query/executionManager';
import type { ResultViewManager } from '../results/resultViewManager';

export interface ConnectionSelectionArg {
  readonly connectionId: string;
}

export interface ConnectionTreeRefreshArg extends ConnectionSelectionArg {
  readonly kind?: string;
}

export interface TablePreviewArg extends ConnectionSelectionArg {
  readonly catalog: string;
  readonly schema: string;
  readonly table: string;
}

export interface CommandRegistrationDependencies {
  readonly connectionManager: ConnectionManager;
  readonly driverManager: DriverManager;
  readonly connectionTreeProvider: ConnectionTreeProvider;
  readonly connectionFormManager: ConnectionFormManager;
  readonly queryExecutionManager: QueryExecutionManager;
  readonly resultViewManager: ResultViewManager;
}

export type CommandRegistrations = readonly Disposable[];
