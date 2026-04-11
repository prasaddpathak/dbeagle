export const EXTENSION_PREFIX = 'dbeagle';

export const COMMANDS = {
  addConnection: 'dbeagle.addConnection',
  enableReadOnlyMode: 'dbeagle.enableReadOnlyMode',
  disableReadOnlyMode: 'dbeagle.disableReadOnlyMode',
  connect: 'dbeagle.connect',
  connectToolbar: 'dbeagle.connectToolbar',
  connectToolbarTrino: 'dbeagle.connectToolbarTrino',
  connectToolbarPostgres: 'dbeagle.connectToolbarPostgres',
  connectToolbarMySql: 'dbeagle.connectToolbarMySql',
  connectToolbarMssql: 'dbeagle.connectToolbarMssql',
  connectToolbarVertica: 'dbeagle.connectToolbarVertica',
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
  focusParameters: 'dbeagle.focusParameters',
  deleteScratch: 'dbeagle.deleteScratch',
  clearQueryParameters: 'dbeagle.clearQueryParameters',
  newScratch: 'dbeagle.newScratch',
  openScratch: 'dbeagle.openScratch',
  renameScratch: 'dbeagle.renameScratch',
  revealScratchFolder: 'dbeagle.revealScratchFolder',
  revealOutlineItem: 'dbeagle.revealOutlineItem',
  expandAllOutline: 'dbeagle.expandAllOutline',
} as const;

export const VIEW_IDS = {
  connections: 'dbeagle.connections',
  results: 'dbeagle.results',
  parameters: 'dbeagle.parameters',
  queryOutline: 'dbeagle.queryOutline',
  scratches: 'dbeagle.scratches',
} as const;

export const CONTEXT_KEYS = {
  hasActiveConnection: 'dbeagle.hasActiveConnection',
  activeConnectionDriver: 'dbeagle.activeConnectionDriver',
  readOnlyModeEnabled: 'dbeagle.readOnlyModeEnabled',
} as const;
