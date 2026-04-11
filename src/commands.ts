import { registerConnectionCommands } from './commandHandlers/connection';
import { registerQueryCommands } from './commandHandlers/query';
import { registerScratchCommands } from './commandHandlers/scratch';
import { registerSchemaCommands } from './commandHandlers/schema';
import type { CommandRegistrationDependencies } from './commandHandlers/types';
import type { ScratchService } from './scratches/scratchService';

export function registerCommands(
  connectionManager: CommandRegistrationDependencies['connectionManager'],
  driverManager: CommandRegistrationDependencies['driverManager'],
  connectionTreeProvider: CommandRegistrationDependencies['connectionTreeProvider'],
  connectionFormManager: CommandRegistrationDependencies['connectionFormManager'],
  queryExecutionManager: CommandRegistrationDependencies['queryExecutionManager'],
  queryParametersManager: CommandRegistrationDependencies['queryParametersManager'],
  resultViewManager: CommandRegistrationDependencies['resultViewManager'],
  scratchService: ScratchService,
) {
  const dependencies: CommandRegistrationDependencies = {
    connectionManager,
    driverManager,
    connectionTreeProvider,
    connectionFormManager,
    queryExecutionManager,
    queryParametersManager,
    resultViewManager,
    scratchService,
  };

  return [
    ...registerConnectionCommands(dependencies),
    ...registerQueryCommands(dependencies),
    ...registerScratchCommands(dependencies),
    ...registerSchemaCommands(dependencies),
  ];
}
