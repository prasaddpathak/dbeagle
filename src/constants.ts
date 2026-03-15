export const EXTENSION_PREFIX = 'dbeagle';

export const COMMANDS = {
  connect: 'dbeagle.connect',
  disconnect: 'dbeagle.disconnect',
  runQuery: 'dbeagle.runQuery',
  refreshSchema: 'dbeagle.refreshSchema',
  focusConnections: 'dbeagle.focusConnections',
} as const;

export const VIEW_IDS = {
  connections: 'dbeagle.connections',
} as const;
