import {
  commands,
  env,
  window,
  workspace,
} from 'vscode';

import { isResultChartType, isResultViewMode } from './charting';
import type { QueryResultSession } from './session';
import type { ResultViewWebviewInboundMessage } from './types';
import { buildDefaultExportUri } from './webview';

export async function handleResultViewMessage(options: {
  readonly session: QueryResultSession;
  readonly message: Exclude<ResultViewWebviewInboundMessage, { readonly type: 'ready' }>;
  readonly detachActiveSession: () => Promise<void>;
}): Promise<void> {
  const { session, message } = options;

  switch (message.type) {
    case 'requestPage':
      session.requestPage(message.pageIndex);
      break;
    case 'setPageSize':
      session.setPageSize(message.pageSize);
      break;
    case 'rerunQuery': {
      const editor = session.getEditor();
      if (!editor) {
        await window.showInformationMessage('Open a SQL editor to rerun this result.');
        break;
      }

      await window.showTextDocument(editor.document, editor.viewColumn);
      await commands.executeCommand('dbeagle.runQuery');
      break;
    }
    case 'switchConnection':
      await commands.executeCommand('dbeagle.connect');
      break;
    case 'setViewMode':
      if (isResultViewMode(message.viewMode)) {
        session.setViewMode(message.viewMode);
      }
      break;
    case 'toggleSort':
      session.toggleSort(message.columnIndex);
      break;
    case 'setFilter':
      session.setFilter(message.columnIndex, message.value);
      break;
    case 'setSearch':
      session.setSearchQuery(message.query);
      break;
    case 'setChartType':
      if (isResultChartType(message.chartType)) {
        session.setChartType(message.chartType);
      }
      break;
    case 'setChartMapping':
      session.setChartMapping(message.xColumnIndex, message.yColumnIndex);
      break;
    case 'selectCell':
      session.selectCell(message.rowIndex, message.columnIndex);
      break;
    case 'copySelection': {
      const text = session.getSelectedText();
      if (text) {
        await env.clipboard.writeText(text);
        await window.showInformationMessage('Copied the selected result cell.');
      }
      break;
    }
    case 'copyText': {
      if (message.text.trim().length > 0) {
        await env.clipboard.writeText(message.text);
        await window.showInformationMessage(message.label ?? 'Copied the selected results.');
      }
      break;
    }
    case 'copyError': {
      const text = session.getErrorText();
      if (text) {
        await env.clipboard.writeText(text);
        await window.showInformationMessage('Copied the query error.');
      }
      break;
    }
    case 'export':
      await exportSessionResults(session, message.format);
      break;
    case 'exportChart':
      await exportChartImage(session, message.dataUrl);
      break;
    case 'cancel':
      session.cancelQuery();
      break;
    case 'detach':
      await options.detachActiveSession();
      break;
  }
}

async function exportSessionResults(
  session: QueryResultSession,
  format: 'csv' | 'json',
): Promise<void> {
  if (!session.toViewModel().canInteract) {
    await window.showInformationMessage('Wait for the query to finish before exporting results.');
    return;
  }

  const target = await window.showSaveDialog({
    defaultUri: buildDefaultExportUri(session, format),
    filters: format === 'csv' ? { CSV: ['csv'] } : { JSON: ['json'] },
    saveLabel: format === 'csv' ? 'Export CSV' : 'Export JSON',
  });
  if (!target) {
    return;
  }

  const rowsExported = session.export(format, target.fsPath);
  await window.showInformationMessage(`Exported ${rowsExported} row${rowsExported === 1 ? '' : 's'} to ${target.fsPath}.`);
}

async function exportChartImage(session: QueryResultSession, dataUrl: string): Promise<void> {
  const [, base64Payload] = dataUrl.match(/^data:image\/png;base64,(.+)$/) ?? [];
  if (!base64Payload) {
    await window.showErrorMessage('Could not export the chart because the PNG payload was invalid.');
    return;
  }

  const target = await window.showSaveDialog({
    defaultUri: buildDefaultExportUri(session, 'png'),
    filters: { PNG: ['png'] },
    saveLabel: 'Export PNG',
  });
  if (!target) {
    return;
  }

  await workspace.fs.writeFile(target, Uint8Array.from(Buffer.from(base64Payload, 'base64')));
  await window.showInformationMessage(`Exported chart PNG to ${target.fsPath}.`);
}
