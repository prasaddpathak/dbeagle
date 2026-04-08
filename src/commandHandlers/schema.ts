import { commands, window } from 'vscode';

import { getConfiguration } from '../config';
import { COMMANDS, VIEW_IDS } from '../constants';
import { normalizeConnectionSchemaSelections } from '../metadata/schemaScope';
import {
  getConnectionCatalog,
  getConnectionSchema,
  getConnectionTimeoutSeconds,
} from '../types/connections';
import {
  isConnectionTreeRefreshArg,
  isTablePreviewArg,
  resolveConnection,
} from './helpers';
import type { CommandRegistrationDependencies, CommandRegistrations } from './types';

export function registerSchemaCommands(
  dependencies: CommandRegistrationDependencies,
): CommandRegistrations {
  const { connectionManager, connectionTreeProvider, driverManager, resultViewManager } = dependencies;

  return [
    commands.registerCommand(COMMANDS.selectSchemas, async (value?: unknown) => {
      const connection = await resolveConnection(
        dependencies,
        value,
        'Select a connection to scope by schema',
      );
      if (!connection) {
        return;
      }

      try {
        const schemaItems = await window.withProgress(
          {
            location: 15,
            title: `Loading schemas for ${connection.name}`,
          },
          async () => {
            const defaultCatalog = getConnectionCatalog(connection);
            const defaultSchema = getConnectionSchema(connection);
            const catalogs = defaultCatalog
              ? [{ name: defaultCatalog }]
              : await driverManager.getCatalogs(connection);

            const schemaGroups = await Promise.all(
              catalogs.map(async (catalog) => ({
                catalog: catalog.name,
                schemas: await driverManager.getSchemas(connection, catalog.name),
              })),
            );

            return schemaGroups.flatMap(({ catalog, schemas }) =>
              schemas.map((schema) => ({
                label: schema.name,
                description: catalog,
                detail:
                  defaultCatalog === catalog
                    ? defaultSchema === schema.name
                      ? 'Default catalog and schema'
                      : 'Default catalog'
                    : undefined,
                picked:
                  connection.activeSchemas?.some(
                    (selection) => selection.catalog === catalog && selection.schema === schema.name,
                  ) ?? false,
                catalog,
                schema: schema.name,
              })),
            );
          },
        );

        if (schemaItems.length === 0) {
          await window.showInformationMessage(`No schemas were returned for ${connection.name}.`);
          return;
        }

        const pickedItems = await window.showQuickPick(schemaItems, {
          title: `Select active schemas for ${connection.name}`,
          placeHolder: 'Pick the schemas DBeagle should surface. Leave all unchecked to show every schema.',
          canPickMany: true,
          ignoreFocusOut: true,
          matchOnDescription: true,
          matchOnDetail: true,
        });

        if (!pickedItems) {
          return;
        }

        const activeSchemas = normalizeConnectionSchemaSelections(
          pickedItems.map((item) => ({
            catalog: item.catalog,
            schema: item.schema,
          })),
        );

        await connectionManager.updateConnectionSchemaScope(connection.id, activeSchemas);
        connectionTreeProvider.refresh(connection.id);

        const selectionCount = activeSchemas?.length ?? 0;
        await window.showInformationMessage(
          selectionCount === 0
            ? `Cleared the schema scope for ${connection.name}. DBeagle will show every schema again.`
            : `Updated ${connection.name} to use ${selectionCount} active schema${selectionCount === 1 ? '' : 's'}.`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The schema scope could not be updated.';
        await window.showErrorMessage(`Could not load schemas for ${connection.name}. ${message}`);
      }
    }),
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

      const previewSql = driverManager.buildTablePreviewSql(
        connection,
        {
          catalog: value.catalog,
          schema: value.schema,
          table: value.table,
        },
        100,
      );
      const previewLabel = `${value.catalog}.${value.schema}.${value.table}`;
      const previewSession = resultViewManager.createSession(
        {
          documentLabel: previewLabel,
          connectionName: connection.name,
          sql: previewSql,
          pageSize: getConfiguration().resultGridPageSize,
          statementIndex: 0,
          totalStatements: 1,
          statementType: 'preview',
          selectionUsed: false,
          cancel: () => {},
        },
        {
          revealInMainView: true,
        },
      );

      try {
        await commands.executeCommand(`${VIEW_IDS.results}.focus`);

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
                timeoutSeconds: getConnectionTimeoutSeconds(connection) ?? getConfiguration().queryTimeoutSeconds,
              }),
            ),
        );
        if (result.columns.length > 0 || result.rows.length > 0) {
          previewSession.appendPage({
            columns: result.columns,
            rows: result.rows,
            pageNumber: 0,
            isLast: true,
            queryId: result.queryId,
            stats: result.stats ?? {
              rowCount: result.rowCount,
              executionTimeMs: result.executionTimeMs,
            },
          });
        }

        previewSession.complete({
          executionTimeMs: result.executionTimeMs,
          queryId: result.queryId,
          truncated: result.truncated,
          statusMessage: result.truncated
            ? `Showing the first ${result.rowCount} rows from ${previewLabel}.`
            : `Previewed ${result.rowCount} row${result.rowCount === 1 ? '' : 's'} from ${previewLabel}.`,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The preview query failed.';
        previewSession.fail(message);
        await window.showErrorMessage(`Could not preview ${previewLabel}. ${message}`);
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
            const scopedCatalogs =
              activeConnection.activeSchemas && activeConnection.activeSchemas.length > 0
                ? catalogs.filter((catalog) =>
                    activeConnection.activeSchemas?.some(
                      (selection) => selection.catalog === catalog.name,
                    ),
                  )
                : catalogs;
            const selectedCatalog =
              getConnectionCatalog(activeConnection) ?? scopedCatalogs[0]?.name ?? catalogs[0]?.name;

            progress.report({
              message: `Loaded ${scopedCatalogs.length} catalog${scopedCatalogs.length === 1 ? '' : 's'}`,
            });

            if (
              activeConnection.activeSchemas &&
              activeConnection.activeSchemas.length > 0 &&
              scopedCatalogs.length === 0
            ) {
              return `Schema refresh completed, but the active schema scope for ${activeConnection.name} does not match any returned catalogs.`;
            }

            if (!selectedCatalog) {
              return `Schema refresh completed, but no catalogs were returned by ${driver.displayName}.`;
            }

            const schemas = await driverManager.getSchemas(activeConnection, selectedCatalog);
            const scopedSchemas =
              activeConnection.activeSchemas && activeConnection.activeSchemas.length > 0
                ? schemas.filter((schema) =>
                    activeConnection.activeSchemas?.some(
                      (selection) =>
                        selection.catalog === schema.catalog && selection.schema === schema.name,
                    ),
                  )
                : schemas;
            const selectedSchema =
              getConnectionSchema(activeConnection) ?? scopedSchemas[0]?.name ?? schemas[0]?.name;

            progress.report({
              message: `${selectedCatalog}: ${scopedSchemas.length} schema${scopedSchemas.length === 1 ? '' : 's'}`,
            });

            if (
              activeConnection.activeSchemas &&
              activeConnection.activeSchemas.length > 0 &&
              scopedSchemas.length === 0
            ) {
              return `Schema refresh completed for ${selectedCatalog}, but no schemas matched the active schema scope.`;
            }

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

            return `Schema refresh complete. ${scopedCatalogs.length} catalog${scopedCatalogs.length === 1 ? '' : 's'} available. ${detail}.`;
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
