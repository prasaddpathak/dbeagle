export const EXTENSION_PREFIX = 'dbeagle';

export const COMMANDS = {
  addConnection: 'dbeagle.addConnection',
  connect: 'dbeagle.connect',
  disconnect: 'dbeagle.disconnect',
  detachResults: 'dbeagle.detachResults',
  editConnection: 'dbeagle.editConnection',
  removeConnection: 'dbeagle.removeConnection',
  duplicateConnection: 'dbeagle.duplicateConnection',
  selectSchemas: 'dbeagle.selectSchemas',
  previewTable: 'dbeagle.previewTable',
  runQuery: 'dbeagle.runQuery',
  refreshSchema: 'dbeagle.refreshSchema',
  focusConnections: 'dbeagle.focusConnections',
  focusResults: 'dbeagle.focusResults',
} as const;

export const VIEW_IDS = {
  connections: 'dbeagle.connections',
  results: 'dbeagle.results',
} as const;
