import { exportCurrentChartPng, renderChartCanvas } from './chart';
import {
  resolveButtonMessage,
  resolveChangeMessage,
  resolveGridKeyboardAction,
  resolveInputMessage,
} from './events';
import { renderResultsView } from './render';
import {
  captureFocusSnapshot,
  captureGridScrollSnapshot,
  clearSelection,
  getColumnWidth,
  getSelection,
  moveColumn,
  restoreFocusSnapshot,
  restoreGridScrollSnapshot,
  setColumnWidth,
  setSelection,
  syncSessionPresentationState,
} from './state';
import type {
  ExtensionStateMessage,
} from './types';

const vscode = window.acquireVsCodeApi?.();
const root = document.getElementById('app');
const filterTimers = new Map<number, number>();

let currentState: ExtensionStateMessage = {
  type: 'state',
  mainView: document.body.dataset.mainView === 'true',
};
let pageDraft = '1';
let searchDraft = '';
let eventsBound = false;
let exportMenuOpen = false;
let detailsMenuOpen = false;
let draggedColumnPosition: number | undefined;

function postMessage(message: unknown): void {
  vscode?.postMessage(message);
}

function render(): void {
  if (!root) {
    return;
  }

  const focusSnapshot = captureFocusSnapshot(root);
  const gridScrollSnapshot = captureGridScrollSnapshot(root);
  root.innerHTML = renderResultsView(currentState, {
    pageDraft,
    searchDraft,
    exportMenuOpen,
    detailsMenuOpen,
  });
  restoreFocusSnapshot(root, focusSnapshot);
  restoreGridScrollSnapshot(root, gridScrollSnapshot);
  bindEvents();
  void renderChartCanvas(root, currentState.session);
}

function bindEvents(): void {
  if (!root || eventsBound) {
    return;
  }

  eventsBound = true;

  root.addEventListener('input', (event) => {
    const session = currentState.session;
    if (!session) {
      return;
    }

    const target = event.target as HTMLElement | null;
    if (!(target instanceof HTMLInputElement)) {
      return;
    }

    if (target.id === 'search-input') {
      searchDraft = target.value;
    }

    const message = resolveInputMessage({
      id: target.id,
      value: target.value,
      filterColumn: target.dataset.filterColumn,
    });
    if (!message) {
      return;
    }

    const debounceKey = message.type === 'setFilter' ? message.columnIndex : -1;
    window.clearTimeout(filterTimers.get(debounceKey));
    filterTimers.set(
      debounceKey,
      window.setTimeout(() => {
        postMessage(message);
      }, 180),
    );
  });

  root.addEventListener('change', (event) => {
    const session = currentState.session;
    if (!session) {
      return;
    }

    const target = event.target as HTMLElement | null;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) {
      return;
    }

    const change = resolveChangeMessage(session, {
      id: target.id,
      value: target.value,
    });
    if (change) {
      if (change.pageDraft) {
        pageDraft = change.pageDraft;
      }
      postMessage(change.message);
    }
  });

  root.addEventListener('click', (event) => {
    const session = currentState.session;
    if (!session) {
      return;
    }

    const target = event.target as HTMLElement | null;
    if (!target) {
      return;
    }

    const insideDetailsMenu = !!target.closest('#details-menu');
    let shouldRender = false;
    const button = target.closest('button');
    if (button) {
      if (button.id !== 'export-toggle' && button.dataset.exportFormat === undefined) {
        exportMenuOpen = false;
        shouldRender = true;
      }

      if (button.id !== 'toggle-details' && !insideDetailsMenu) {
        detailsMenuOpen = false;
        shouldRender = true;
      }

      if (button.id === 'export-toggle') {
        exportMenuOpen = !exportMenuOpen;
        detailsMenuOpen = false;
        render();
        return;
      }
      if (button.id === 'toggle-details') {
        detailsMenuOpen = !detailsMenuOpen;
        exportMenuOpen = false;
        render();
        return;
      }
      const message = resolveButtonMessage(
        session,
        {
          id: button.id,
          action: button.dataset.action,
          column: button.dataset.column,
          exportFormat: button.dataset.exportFormat,
          chartType: button.dataset.chartType,
        },
        exportCurrentChartPng(),
      );
      if (message) {
        if (button.dataset.exportFormat !== undefined) {
          exportMenuOpen = false;
          detailsMenuOpen = false;
        }
        if (shouldRender) {
          render();
        }
        postMessage(message);
        return;
      }
    }

    if (!insideDetailsMenu) {
      detailsMenuOpen = false;
    }
    exportMenuOpen = false;

    const pointerEvent = event as MouseEvent;

    const rowTarget = target.closest<HTMLElement>('[data-select-row]');
    if (rowTarget) {
      const rowIndex = Number(rowTarget.dataset.selectRow);
      const current = getSelection(session);
      const anchorRowIndex =
        pointerEvent.shiftKey && current?.kind === 'row' ? current.anchorRowIndex : rowIndex;
      setSelection(session, { kind: 'row', anchorRowIndex, focusRowIndex: rowIndex });
      render();
      return;
    }

    const columnTarget = target.closest<HTMLElement>('[data-select-column]');
    if (columnTarget) {
      const columnPosition = Number(columnTarget.dataset.selectColumn);
      const current = getSelection(session);
      const anchorColumnPosition =
        pointerEvent.shiftKey && current?.kind === 'column'
          ? current.anchorColumnPosition
          : columnPosition;
      setSelection(session, {
        kind: 'column',
        anchorColumnPosition,
        focusColumnPosition: columnPosition,
      });
      render();
      return;
    }

    const cellTarget = target.closest<HTMLElement>('[data-row][data-column-position]');
    if (cellTarget) {
      const rowIndex = Number(cellTarget.dataset.row);
      const columnPosition = Number(cellTarget.dataset.columnPosition);
      const current = getSelection(session);
      const anchor =
        pointerEvent.shiftKey && current?.kind === 'cell'
          ? current.anchor
          : { rowIndex, columnPosition };
      setSelection(session, {
        kind: 'cell',
        anchor,
        focus: { rowIndex, columnPosition },
      });
      render();
      return;
    }

    if (shouldRender) {
      render();
    }
  });

  root.addEventListener('keydown', (event) => {
    const gridScroll = root.querySelector<HTMLElement>('#grid-scroll');
    if (!gridScroll || event.target !== gridScroll) {
      return;
    }

    if (!currentState.session || currentState.session.rows.length === 0) {
      return;
    }

    const keyboardAction = resolveGridKeyboardAction({
      session: currentState.session,
      selection: getSelection(currentState.session),
      key: event.key,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
    });
    if (!keyboardAction.handled) {
      return;
    }

    event.preventDefault();
    if (keyboardAction.clearSelection) {
      clearSelection(currentState.session);
      render();
      return;
    }

    if (keyboardAction.copyText) {
      postMessage({ type: 'copyText', text: keyboardAction.copyText, label: 'Copied the selected grid values.' });
      return;
    }

    if (keyboardAction.nextSelection) {
      setSelection(currentState.session, keyboardAction.nextSelection);
      render();
    }
  });

  root.addEventListener('mousedown', (event) => {
    const session = currentState.session;
    if (!session) {
      return;
    }

    const handle = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-resize-column]');
    if (!handle) {
      return;
    }

    const columnIndex = Number(handle.dataset.resizeColumn);
    const startX = event.clientX;
    const startWidth = getColumnWidth(session, columnIndex);
    let pendingWidth = startWidth;
    let frame = 0;

    const applyWidth = () => {
      frame = 0;
      root.querySelectorAll<HTMLElement>(`col[data-col-index="${columnIndex}"]`).forEach((col) => {
        col.style.width = `${pendingWidth}px`;
      });
    };

    const onMove = (moveEvent: MouseEvent) => {
      pendingWidth = Math.max(96, startWidth + moveEvent.clientX - startX);
      if (frame === 0) {
        frame = window.requestAnimationFrame(applyWidth);
      }
    };
    const onUp = () => {
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
        applyWidth();
      }
      setColumnWidth(session, columnIndex, pendingWidth);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    event.preventDefault();
    event.stopPropagation();
  });

  root.addEventListener('dragstart', (event) => {
    const header = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-drag-column]');
    if (!header) {
      return;
    }

    draggedColumnPosition = Number(header.dataset.dragColumn);
    event.dataTransfer?.setData('text/plain', String(draggedColumnPosition));
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
    }
  });

  root.addEventListener('dragover', (event) => {
    const header = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-drag-column]');
    if (!header || draggedColumnPosition === undefined) {
      return;
    }

    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
  });

  root.addEventListener('drop', (event) => {
    const session = currentState.session;
    const header = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-drag-column]');
    if (!session || !header || draggedColumnPosition === undefined) {
      return;
    }

    event.preventDefault();
    moveColumn(session, draggedColumnPosition, Number(header.dataset.dragColumn));
    draggedColumnPosition = undefined;
    render();
  });

  root.addEventListener('dragend', () => {
    draggedColumnPosition = undefined;
  });
}

window.addEventListener('message', (event: MessageEvent<ExtensionStateMessage>) => {
  if (event.data?.type !== 'state') {
    return;
  }

  syncSessionPresentationState(event.data.session);
  currentState = event.data;
  pageDraft = String((event.data.session?.pageIndex ?? 0) + 1);
  searchDraft = event.data.session?.searchQuery ?? '';
  render();
});

render();
postMessage({ type: 'ready' });

export {};
