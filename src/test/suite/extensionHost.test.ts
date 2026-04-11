import assert from 'node:assert/strict';

import * as vscode from 'vscode';

async function activateExtension(): Promise<vscode.Extension<unknown>> {
  const extension = vscode.extensions.getExtension('prasadpathak.dbeagle');
  assert.ok(extension, 'Expected the DBeagle extension to be installed in the test host.');

  await extension.activate();
  assert.equal(extension.isActive, true, 'Expected the DBeagle extension to activate.');
  return extension;
}

suite('DBeagle Extension Host', () => {
  test('registers the contributed commands on activation', async () => {
    await activateExtension();

    const commands = await vscode.commands.getCommands(true);
    for (const commandId of [
      'dbeagle.addConnection',
      'dbeagle.connect',
      'dbeagle.runQuery',
      'dbeagle.focusConnections',
      'dbeagle.focusResults',
      'dbeagle.focusParameters',
    ]) {
      assert.ok(commands.includes(commandId), `Expected ${commandId} to be registered.`);
    }
  });

  test('provides SQL document symbols through the VS Code host', async () => {
    await activateExtension();

    const document = await vscode.workspace.openTextDocument({
      language: 'sql',
      content: 'WITH sales AS (SELECT 1 AS order_id) SELECT * FROM sales;',
    });
    await vscode.window.showTextDocument(document);

    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider',
      document.uri,
    );

    assert.ok(symbols && symbols.length > 0, 'Expected at least one SQL outline symbol.');
    assert.ok(
      symbols.some((symbol) => symbol.name === 'SELECT'),
      'Expected the SQL parser to surface a top-level SELECT statement symbol.',
    );
    assert.ok(
      symbols.some((symbol) => symbol.children.some((child) => child.name === 'sales')),
      'Expected the SQL parser to surface the CTE name as a child symbol.',
    );
  });

  test('provides SQL completions through the VS Code host', async () => {
    await activateExtension();

    const document = await vscode.workspace.openTextDocument({
      language: 'sql',
      content: 'SEL',
    });
    await vscode.window.showTextDocument(document);

    const completionList = await vscode.commands.executeCommand<vscode.CompletionList>(
      'vscode.executeCompletionItemProvider',
      document.uri,
      new vscode.Position(0, 3),
    );

    const labels = completionList.items.map((item) =>
      typeof item.label === 'string' ? item.label : item.label.label,
    );
    assert.ok(labels.includes('SELECT'), 'Expected SELECT to be suggested in a SQL editor.');
  });

  test('resolves the contributed views without throwing', async () => {
    await activateExtension();

    await vscode.commands.executeCommand('workbench.view.extension.dbeagle');
    await vscode.commands.executeCommand('dbeagle.focusConnections');
    await vscode.commands.executeCommand('dbeagle.focusParameters');
    await vscode.commands.executeCommand('dbeagle.focusResults');
  });
});
