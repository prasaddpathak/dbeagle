#!/usr/bin/env node
import './cli/allocator';
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { once } from 'node:events';
import { DBeagleRuntime } from './runtime/runtime';
import type { QueryStatus } from './runtime/contracts';
import { serveStdio } from './runtime/server';
import { serveMcp } from './cli/mcp';
import { version } from '../package.json';

const HELP = `DBeagle ${version} — database tools for humans and agents

Usage:
  dbeagle connections list [--json]
  dbeagle connections save --file profile.json
  dbeagle connections remove --connection ID
  dbeagle connections test --connection ID
  dbeagle query --connection ID [--sql SQL | --file query.sql | stdin]
  dbeagle metadata catalogs|schemas|tables|columns|search --connection ID
  dbeagle format [--sql SQL | --file query.sql | stdin] [--dialect postgres]
  dbeagle mcp serve
  dbeagle mcp config --client codex|claude|cursor|vscode
  dbeagle serve --stdio
  dbeagle doctor [--json]

Options:
  --page-size N          Rows per page (default 100)
  --max-rows N           Maximum retained rows (default 100000; agent default 100)
  --timeout N            Query timeout in seconds (default 300; 0 disables for humans)
  --format table|json|ndjson   Query output (default table)
  --output PATH         Export retained result to CSV/JSON, selected by extension
  --allow-writes        Explicitly allow writes for this human CLI invocation
  --catalog NAME --schema NAME --table NAME --search TEXT
  --data-dir PATH       Profile directory (default ~/.dbeagle or DBEAGLE_DATA_DIR)
  --root PATH           Runtime asset root (normally detected automatically)

Profiles contain configuration and secret references, never plaintext passwords.
MCP only exposes profiles with mcpEnabled: true and never permits writes.
`;

async function readSql(values: Record<string, string | boolean | undefined>): Promise<string> {
  if (typeof values.sql === 'string' && typeof values.file === 'string') throw new Error('Choose --sql or --file, not both.');
  if (typeof values.sql === 'string') return values.sql;
  if (typeof values.file === 'string') return readFile(path.resolve(values.file), 'utf8');
  if (process.stdin.isTTY) throw new Error('Provide --sql, --file, or SQL on stdin.');
  let sql = '';
  for await (const chunk of process.stdin) {
    sql += String(chunk);
    if (Buffer.byteLength(sql) > 1024 * 1024) throw new Error('SQL input exceeds 1 MiB.');
  }
  return sql;
}

function numberOption(value: string | boolean | undefined, name: string, minimum = 1): number | undefined {
  if (value === undefined) return undefined;
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < minimum) throw new Error(`${name} must be an integer of at least ${minimum}.`);
  return result;
}

async function write(text: string): Promise<void> {
  if (!process.stdout.write(text)) await once(process.stdout, 'drain');
}

/** Exits shortly after `output` has taken everything written to it, so a slow reader still gets the last rows. */
export function exitOnceFlushed(output: NodeJS.WritableStream, exit: () => void): void {
  output.write('', () => { setTimeout(exit, 500).unref(); });
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }, json: { type: 'boolean' }, stdio: { type: 'boolean' },
    connection: { type: 'string', short: 'c' }, sql: { type: 'string' }, file: { type: 'string', short: 'f' }, format: { type: 'string' },
    output: { type: 'string' }, 'page-size': { type: 'string' }, 'max-rows': { type: 'string' }, timeout: { type: 'string' },
    'allow-writes': { type: 'boolean' }, 'data-dir': { type: 'string' }, root: { type: 'string' }, client: { type: 'string' },
    catalog: { type: 'string' }, schema: { type: 'string' }, table: { type: 'string' }, search: { type: 'string' }, dialect: { type: 'string' },
  } });
  if (values.version) { await write(`${version}\n`); return; }
  if (values.help || positionals.length === 0) { await write(HELP); return; }
  const [command, subcommand] = positionals;
  const root = path.resolve(values.root ?? process.env.DBEAGLE_ROOT ?? path.join(__dirname, '..'));
  const dataDir = values['data-dir'] ?? process.env.DBEAGLE_DATA_DIR;
  if (command === 'mcp' && subcommand === 'config') {
    const commandPath = process.execPath;
    const launchArgs = [path.join(root, 'dist/cli.js'), 'mcp', 'serve', ...(dataDir ? ['--data-dir', path.resolve(dataDir)] : [])];
    if (values.client === 'codex') {
      await write(`[mcp_servers.dbeagle]\ncommand = ${JSON.stringify(commandPath)}\nargs = ${JSON.stringify(launchArgs)}\n`);
    } else if (['claude', 'cursor', 'vscode'].includes(values.client ?? '')) {
      const config = values.client === 'vscode' ? { servers: { dbeagle: { type: 'stdio', command: commandPath, args: launchArgs } } } : { mcpServers: { dbeagle: { command: commandPath, args: launchArgs } } };
      await write(`${JSON.stringify(config, null, 2)}\n`);
    } else throw new Error('--client must be codex, claude, cursor, or vscode.');
    return;
  }
  const runtime = new DBeagleRuntime({ root, dataDir, mode: command === 'mcp' ? 'agent' : 'human' });
  const shutdown = () => { void runtime.dispose().finally(() => { process.exit(130); }); };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  try {
    if (command === 'serve' && values.stdio) { await serveStdio(runtime); return; }
    if (command === 'mcp' && subcommand === 'serve') { await serveMcp(runtime, version); return; }
    if (command === 'doctor') {
      const checks: Record<string, unknown> = { version, node: process.version, platform: `${process.platform}-${process.arch}`, root, ...await runtime.invoke('system.info') as object };
      for (const [key, file] of Object.entries({ parser: 'dist/sql-parser/sql_parser.js', native: `native/index.${process.platform}-${process.arch}${process.platform === 'win32' ? '-msvc' : process.platform === 'linux' ? '-gnu' : ''}.node` })) {
        try { await access(path.join(root, file)); checks[key] = 'available'; } catch { checks[key] = 'missing'; process.exitCode = 1; }
      }
      await write(`${JSON.stringify(checks, null, 2)}\n`); return;
    }
    if (command === 'connections') {
      if (!['list', 'save', 'remove', 'test'].includes(subcommand)) throw new Error('Unknown connections command.');
      const params = subcommand === 'save'
        ? { profile: JSON.parse(await readFile(path.resolve(values.file ?? ''), 'utf8')) as unknown }
        : { connectionId: values.connection };
      const result = await runtime.invoke(`connections.${subcommand}`, params);
      await write(`${JSON.stringify(result, null, 2)}\n`);
      if (subcommand === 'test' && (result as { ok?: boolean }).ok === false) process.exitCode = 1;
      return;
    }
    if (command === 'metadata') {
      if (!['catalogs', 'schemas', 'tables', 'columns', 'search'].includes(subcommand)) throw new Error('Unknown metadata command.');
      await write(`${JSON.stringify(await runtime.invoke(`metadata.${subcommand}`, { connectionId: values.connection, catalog: values.catalog, schema: values.schema, table: values.table, search: values.search }), null, 2)}\n`); return;
    }
    if (command === 'format') {
      const formatted = await runtime.invoke('sql.format', { sql: await readSql(values), dialect: values.dialect ?? 'ansi' }) as { formattedSql: string };
      await write(`${formatted.formattedSql}\n`); return;
    }
    if (command !== 'query') throw new Error('Unknown command. Use dbeagle --help.');
    const format = values.json ? 'json' : values.format ?? 'table';
    if (!['table', 'json', 'ndjson'].includes(format)) throw new Error('--format must be table, json, or ndjson.');
    const pageSize = numberOption(values['page-size'], '--page-size') ?? 100;
    const query = await runtime.invoke('query.start', {
      connectionId: values.connection, sql: await readSql(values), pageSize,
      maxRows: numberOption(values['max-rows'], '--max-rows') ?? 100000,
      timeoutSeconds: numberOption(values.timeout, '--timeout', 0) ?? 300,
      allowWrites: values['allow-writes'] ?? false,
    }) as QueryStatus;
    let status = query;
    let streamedOffset = 0;
    let schemaWritten = false;
    const streamRows = async () => {
      while (streamedOffset < status.rowCount) {
        const page = await runtime.invoke('result.page', { queryId: query.queryId, offset: streamedOffset, limit: pageSize }) as { columns: unknown[]; rows: unknown[][] };
        if (!schemaWritten) { await write(`${JSON.stringify({ type: 'schema', columns: page.columns })}\n`); schemaWritten = true; }
        for (const row of page.rows) await write(`${JSON.stringify({ type: 'row', values: row })}\n`);
        streamedOffset += page.rows.length;
        if (!page.rows.length) break;
      }
    };
    const liveOutput = format === 'ndjson' && !values.output;
    while (status.status === 'running') {
      if (liveOutput) await streamRows();
      await new Promise(resolve => setTimeout(resolve, 30));
      status = await runtime.invoke('query.status', { queryId: query.queryId }) as QueryStatus;
    }
    if (liveOutput) {
      await streamRows();
      if (!schemaWritten) {
        const page = await runtime.invoke('result.page', { queryId: query.queryId, limit: pageSize }) as { columns: unknown[] };
        await write(`${JSON.stringify({ type: 'schema', columns: page.columns })}\n`);
      }
      await write(`${JSON.stringify({ type: 'status', ...status })}\n`);
    }
    if (status.status === 'failed') throw new Error(status.error ?? 'Query failed.');
    if (status.status === 'cancelled') process.exitCode = 130;
    if (values.output) {
      const exportFormat = path.extname(values.output).toLowerCase() === '.json' ? 'json' : 'csv';
      await write(`${JSON.stringify(await runtime.invoke('result.export', { queryId: query.queryId, path: path.resolve(values.output), format: exportFormat }))}\n`);
    } else if (!liveOutput) {
      let offset = 0; let first = true;
      if (format === 'json') await write('{"pages":[');
      do {
        const page = await runtime.invoke('result.page', { queryId: query.queryId, offset, limit: pageSize }) as { columns: { name: string }[]; rows: unknown[][]; totalRows: number };
        if (format === 'json') await write(`${first ? '' : ','}${JSON.stringify(page)}`);
        else if (format === 'ndjson') {
          if (first) await write(`${JSON.stringify({ type: 'schema', columns: page.columns })}\n`);
          for (const row of page.rows) await write(`${JSON.stringify({ type: 'row', values: row })}\n`);
        } else {
          if (first) await write(`${page.columns.map(column => column.name).join('\t')}\n`);
          for (const row of page.rows) await write(`${row.map(value => value === null ? 'NULL' : typeof value === 'object' ? JSON.stringify(value) : String(value).replace(/[\r\n\t]/g, ' ')).join('\t')}\n`);
        }
        first = false; offset += page.rows.length;
        if (page.rows.length === 0) break;
      } while (offset < status.rowCount);
      if (format === 'json') await write(`],"status":${JSON.stringify(status)}}\n`);
      if (format === 'ndjson') await write(`${JSON.stringify({ type: 'status', ...status })}\n`);
    }
    if (status.truncated) process.stderr.write(`DBeagle: result truncated at ${status.rowCount} rows. Change --max-rows to adjust.\n`);
    await runtime.invoke('result.release', { queryId: query.queryId });
  } finally {
    process.removeListener('SIGINT', shutdown); process.removeListener('SIGTERM', shutdown);
    await runtime.dispose();
  }
}

if (require.main === module) {
  process.stdout.on('error', error => { if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0); else throw error; });
  void main().catch(error => { process.stderr.write(`DBeagle: ${error instanceof Error ? error.message : 'Command failed.'}\n`); process.exitCode = 1; })
    // A server that stopped answering leaves sockets open, which would keep a finished process alive.
    .finally(() => exitOnceFlushed(process.stdout, () => process.exit()));
}
