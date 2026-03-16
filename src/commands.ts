import { registerConnectionCommands } from './commandHandlers/connection';
import { registerQueryCommands } from './commandHandlers/query';
import { registerSchemaCommands } from './commandHandlers/schema';
import type { CommandRegistrationDependencies } from './commandHandlers/types';
import type { NativeBinding } from './native/nativeBinding';

export function registerCommands(
  connectionManager: CommandRegistrationDependencies['connectionManager'],
  driverManager: CommandRegistrationDependencies['driverManager'],
  connectionTreeProvider: CommandRegistrationDependencies['connectionTreeProvider'],
  connectionFormManager: CommandRegistrationDependencies['connectionFormManager'],
  _nativeBinding: NativeBinding,
  queryExecutionManager: CommandRegistrationDependencies['queryExecutionManager'],
  resultViewManager: CommandRegistrationDependencies['resultViewManager'],
) {
  const dependencies: CommandRegistrationDependencies = {
    connectionManager,
    driverManager,
    connectionTreeProvider,
    connectionFormManager,
    queryExecutionManager,
    resultViewManager,
  };

  return [
    ...registerConnectionCommands(dependencies),
    ...registerQueryCommands(dependencies),
    ...registerSchemaCommands(dependencies),
  ];
}
