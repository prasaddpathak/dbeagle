import { beforeEach, describe, expect, it, vi } from 'vitest';

const existsSyncMock = vi.hoisted(() => vi.fn());
const requireMock = vi.hoisted(() => vi.fn());
const createRequireMock = vi.hoisted(() => vi.fn(() => requireMock));
const showErrorMessage = vi.hoisted(() => vi.fn());

vi.mock('node:fs', () => ({
  existsSync: existsSyncMock,
}));

vi.mock('node:module', () => ({
  createRequire: createRequireMock,
}));

vi.mock('vscode', () => ({
  window: {
    showErrorMessage,
  },
}));

describe('sql parser module loader', () => {
  beforeEach(() => {
    existsSyncMock.mockReset();
    requireMock.mockReset();
    createRequireMock.mockClear();
    showErrorMessage.mockReset();
    vi.resetModules();
  });

  it('resolves and caches the canonical parser bundle', async () => {
    existsSyncMock.mockReturnValue(true);
    const loadedModule = {
      default: {
        parse_sql: vi.fn(),
        completion_context: vi.fn(),
        replace_completion_metadata: vi.fn(),
        clear_completion_metadata: vi.fn(),
        complete_with_metadata: vi.fn(),
        check_read_only: vi.fn(),
        format_sql: vi.fn(),
        split_statements: vi.fn(),
      },
    };
    requireMock.mockReturnValue(loadedModule);

    const { loadSqlParserModule, resolveSqlParserModulePath } = await import('../src/sql/module');

    expect(resolveSqlParserModulePath()).toMatch(/sql-parser[\\/]sql_parser\.js$/u);
    expect(loadSqlParserModule()).toBe(loadedModule.default);
    expect(loadSqlParserModule()).toBe(loadedModule.default);
    expect(requireMock).toHaveBeenCalledTimes(1);
    expect(requireMock).toHaveBeenCalledWith(resolveSqlParserModulePath());
  });

  it('throws when the canonical parser bundle is missing', async () => {
    existsSyncMock.mockReturnValue(false);

    const { resolveSqlParserModulePath } = await import('../src/sql/module');

    expect(() => resolveSqlParserModulePath()).toThrow(/No SQL parser bundle was found/u);
  });

  it('fails loudly when the parser bundle cannot be loaded', async () => {
    existsSyncMock.mockReturnValue(true);
    requireMock.mockImplementation(() => {
      throw new Error('boom');
    });

    const { loadSqlParserModule } = await import('../src/sql/module');

    expect(() => loadSqlParserModule()).toThrow(/Failed to load the SQL parser WASM bundle/u);
    expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Build the parser'));
  });
});
