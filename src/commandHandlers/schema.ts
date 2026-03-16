import { commands, window } from 'vscode';

import { getConfiguration } from '../config';
import { COMMANDS, VIEW_IDS } from '../constants';
import {
  buildQualifiedTableName,
  formatDuration,
  formatPreview,
  isConnectionTreeRefreshArg,
  isTablePreviewArg,
} from './helpers';
import type { CommandRegistrationDependencies, CommandRegistrations } from './types';

export function registerSchemaCommands(
  dependencies: CommandRegistrationDependencies,
): CommandRegistrations {
  const { connectionManager, connectionTreeProvider, driverManager } = dependencies;

  return [
    commands.registerCommand(COMMANDS.previewTable, async (value?: unknown) => {
      if (!isTablePreviewArg(value)) {
        await window.showWarningMessage('Select a table or view from the DBeagle tree to preview it.');
        return;
      }

      const connection = connectionManager.getConnection(value.connectionId);
      if (!connection) {
        await window.showWarningMessage('The selected DBeagle connection is no longer available.');
        return;
      }

      if (!connectionManager.isActiveConnection(connection.id)) {
        await window.showWarningMessage('Connect to the selected database before previewing a table.');
        return;
      }

      const driver = driverManager.getDriver(connection);
      if (!driver) {
        await window.showErrorMessage(
          `No runtime driver is registered for ${driverManager.getDriverDisplayName(connection.driver)}.`,
        );
        return;
      }

      const qualifiedTableName = buildQualifiedTableName(value.catalog, value.schema, value.table);
      const previewSql = `SELECT * FROM ${qualifiedTableName} LIMIT 100`;

      try {
        const result = await window.withProgress(
          {
            location: 15,
            title: `Previewing ${value.table}`,
          },
          async () =>
            driverManager.execute(
              connection,
              driverManager.createBoundedQueryRequest(previewSql, {
                rowLimit: 100,
                purpose: 'preview',
                timeoutSeconds: connection.timeoutSeconds ?? getConfiguration().queryTimeoutSeconds,
              }),
            ),
        );

        const preview = formatPreview(result.rows, result.columns);
        const summary = result.truncated
          ? `Showing the first ${result.rowCount} rows from ${value.catalog}.${value.schema}.${value.table}.`
          : `Previewed ${result.rowCount} row${result.rowCount === 1 ? '' : 's'} from ${value.catalog}.${value.schema}.${value.table}.`;
        const detail = preview.length > 400 ? `${preview.slice(0, 397)}...` : preview;

        await window.showInformationMessage(
          `${summary} Completed in ${formatDuration(result.executionTimeMs)}.\n\n${detail}`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The preview query failed.';
        await window.showErrorMessage(`Could not preview ${value.catalog}.${value.schema}.${value.table}. ${message}`);
      }
    }),
    commands.registerCommand(COMMANDS.refreshSchema, async (value?: unknown) => {
      const targetConnectionId = isConnectionTreeRefreshArg(value) ? value.connectionId : undefined;
      const activeConnection =
        targetConnectionId !== undefined
          ? connectionManager.getConnection(targetConnectionId)
          : connectionManager.getActiveConnection();

      if (!activeConnection) {
        await window.showInformationMessage('Connect to a database before refreshing the schema.');
        return;
      }

      if (!connectionManager.isActiveConnection(activeConnection.id)) {
        await window.showInformationMessage(`Connect to ${activeConnection.name} before refreshing its schema.`);
        return;
      }

      connectionTreeProvider.refresh(targetConnectionId);

      const driver = driverManager.getDriver(activeConnection);
      if (!driver) {
        await window.showErrorMessage(
          `No runtime driver is registered for ${driverManager.getDriverDisplayName(activeConnection.driver)}.`,
        );
        return;
      }

      try {
        const summary = await window.withProgress(
          {
            location: 15,
            title: `Refreshing schema for ${activeConnection.name}`,
          },
          async (progress) => {
            const catalogs = await driverManager.getCatalogs(activeConnection);
            const selectedCatalog = activeConnection.catalog ?? catalogs[0]?.name;

            progress.report({ message: `Loaded ${catalogs.length} catalog${catalogs.length === 1 ? '' : 's'}` });

            if (!selectedCatalog) {
              return `Schema refresh completed, but no catalogs were returned by ${driver.displayName}.`;
            }

            const schemas = await driverManager.getSchemas(activeConnection, selectedCatalog);
            const selectedSchema = activeConnection.schema ?? schemas[0]?.name;

            progress.report({
              message: `${selectedCatalog}: ${schemas.length} schema${schemas.length === 1 ? '' : 's'}`,
            });

            if (!selectedSchema) {
              return `Schema refresh completed for ${selectedCatalog}. No schemas were returned.`;
            }

            const tables = await driverManager.getTables(activeConnection, selectedCatalog, selectedSchema);
            let detail = `${selectedCatalog}.${selectedSchema}: ${tables.length} table${tables.length === 1 ? '' : 's'} or views`;

            if (tables[0]) {
              const columns = await driverManager.getColumns(
                activeConnection,
                selectedCatalog,
                selectedSchema,
                tables[0].name,
              );
              detail += `. Sample: ${tables[0].name} has ${columns.length} column${columns.length === 1 ? '' : 's'}`;
            }

            return `Schema refresh complete. ${catalogs.length} catalog${catalogs.length === 1 ? '' : 's'} available. ${detail}.`;
          },
        );

        await window.showInformationMessage(summary);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The schema refresh failed.';
        await window.showErrorMessage(`Could not refresh schema for ${activeConnection.name}. ${message}`);
      }
    }),
    commands.registerCommand(COMMANDS.focusConnections, async () => {
      await commands.executeCommand(`${VIEW_IDS.connections}.focus`);
    }),
  ];
}
