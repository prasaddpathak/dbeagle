export const EXTENSION_PREFIX = 'dbeagle';

export const COMMANDS = {
  addConnection: 'dbeagle.addConnection',
  connect: 'dbeagle.connect',
  disconnect: 'dbeagle.disconnect',
  editConnection: 'dbeagle.editConnection',
  removeConnection: 'dbeagle.removeConnection',
  duplicateConnection: 'dbeagle.duplicateConnection',
  previewTable: 'dbeagle.previewTable',
  runQuery: 'dbeagle.runQuery',
  refreshSchema: 'dbeagle.refreshSchema',
  focusConnections: 'dbeagle.focusConnections',
} as const;

export const VIEW_IDS = {
  connections: 'dbeagle.connections',
} as const;
