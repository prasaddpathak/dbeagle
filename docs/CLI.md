# DBeagle CLI and integrations

This document records the headless interface and its current behavior. It separates locally verified implementation from release
gates. The CLI and MCP adapter use the shared Node/Rust runtime, preserve
Trino, PostgreSQL, MySQL, SQL Server, and Vertica, and use 100 rows as the
default result page and stream batch. Agent access is explicitly enabled per
profile and is read-only.

## Status and quick start

The current source is implemented and locally exercised. Local Apple Silicon CLI and VSIX packages are built and tested.
Other-target CI, clean-machine installation, client interoperability and
signed public distribution remain release gates.

    npm ci
    npm run build:release
    npm run cli -- --help
    node dist/cli.js --version

esbuild emits dist/cli.js. package.json declares the dbeagle bin and the
`cli` and `package:cli` scripts. A packaged runtime carries
Node, the native addon, the SQL parser, dependencies, a launcher, license
notices, a doctor result, and a SHA-256 sidecar.

The source command list is:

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

The CLI source has process-level integration coverage for NDJSON streaming,
SIGINT cancellation, the five local databases, and
the official MCP client. A packaged CLI archive has also been exercised
against all five local databases, with separate checks for exact bigint/decimal ordering,
Unicode, and SQL NULL values. See the verification record in
[docs/IMPLEMENTATION.md](./IMPLEMENTATION.md).

## Global options and input

Options parsed by src/cli.ts:

- --help, -h and --version, -v;
- --connection, -c;
- --sql, --file, -f, or stdin as the SQL input;
- --format table|json|ndjson and --json as the query JSON alias;
- --output PATH, which selects CSV unless the extension is .json;
- --page-size N, default 100;
- --max-rows N, default 100000 for a human query;
- --timeout N seconds, default 300; --timeout 0 disables the human timer;
- --allow-writes for this explicitly authorized human CLI query;
- --catalog, --schema, --table, --search, and --dialect;
- --data-dir PATH, --root PATH, --client, and --stdio.

The three SQL input forms are mutually exclusive. SQL input is limited to
1 MiB. Numeric options are safe integers; page size is 1..10000 and retained
rows are 1..1000000 for human runtime calls. Agent calls use narrower limits.
There is no --profile, --quiet, --param, --no-color, or direct --format csv
option. Typed parameter binding and raw SQL fragments remain future contract
work.

--root overrides DBEAGLE_ROOT. --data-dir overrides DBEAGLE_DATA_DIR; when
neither is set, the runtime uses DBEAGLE_HOME and then ~/.dbeagle. Diagnostics
and errors go to stderr. Command data goes to stdout; MCP and private stdio
stdout are protocol-only.

## Connections and profiles

### connections

    dbeagle connections list --json
    dbeagle connections save --file profile.json
    dbeagle connections test --connection PROFILE_ID
    dbeagle connections remove --connection PROFILE_ID

The profile store is <data-dir>/connections.json. Mutations use
connections.lock, a 0700 directory, 0600 temporary files, atomic rename, and
a 10-second lock wait. The current profile shape is:

    {
      "id": "analytics",
      "name": "Analytics",
      "driver": "postgres",
      "settings": {
        "host": "db.example.test",
        "port": 5432,
        "database": "warehouse",
        "schema": "reporting",
        "ssl": true,
        "user": "readonly"
      },
      "activeSchemas": [],
      "mcpEnabled": false,
      "secretRef": {
        "kind": "env",
        "name": "DBEAGLE_ANALYTICS_PASSWORD"
      }
    }

The accepted drivers are trino, postgres, mysql, mssql, and vertica.
Credential values are rejected inside settings. secretRef and
headersSecretRef name an env or keychain reference; the CLI does not take a
password argument. The system provider reads env references on every
platform and uses macOS Keychain for keychain references. Non-macOS keychain
access currently fails with an environment-reference instruction.

connections list filters to mcpEnabled profiles in agent mode. The current
response omits secret values and includes profile reference metadata.
Profile identity can be consumed by CLI, MCP, VS Code, and compatible desktop clients. Live
connections, queries, transactions, and result stores are process-local.
Use DBeagle: Import Shared Connections to add shared profiles to VS Code.
DBeagle: Share Connection with CLI and Desktop can copy a profile and,
optionally, credentials to macOS Keychain. Existing credentials remain intact.

## Metadata and formatting

### metadata

    dbeagle metadata catalogs --connection ID
    dbeagle metadata schemas --connection ID --catalog CATALOG
    dbeagle metadata tables --connection ID --catalog CATALOG --schema SCHEMA
    dbeagle metadata columns --connection ID --catalog CATALOG --schema SCHEMA --table TABLE
    dbeagle metadata search --connection ID --catalog CATALOG --search TEXT

Metadata commands print the driver's JSON catalog/schema/table/column
objects. Search is limited to 100 results by default and 1000 maximum. Live
validation covers all five local databases; portable activeSchemas filtering
and per-driver capability reporting remain contract work.

### format

    dbeagle format --sql 'select * from orders'
    dbeagle format --file query.sql --dialect postgres
    cat query.sql | dbeagle format --dialect trino

format uses the shared SQL parser and writes formattedSql. Dialects are ansi,
mysql, mssql, postgres, trino, and vertica. Parser error and formatting
stability schemas remain subject to API review.

## Query and output

### query

    dbeagle query --connection ID --sql 'SELECT 1'
    dbeagle query --connection ID --file report.sql --format ndjson --max-rows 1000
    dbeagle query --connection ID --format json < report.sql

The CLI starts one query, polls status, reads retained pages, and releases
the query. NDJSON rows are emitted while the query is running; table and JSON
output are emitted after completion. Human queries use read-only parser
checks unless --allow-writes is true. Agent mode always applies the check and
requires one statement. Human mode currently permits multiple read-only
statements.

Output modes:

- table: tab-separated header and rows; SQL NULL is printed as NULL, objects
  as JSON, and line/tab characters in scalar text are replaced with spaces;
- json or --json: an object with pages and final status; pages contain native
  fields including columns, rows, offset, limit, totalRows, visibleRows, and
  finalized;
- ndjson: schema, row, and final status events.

--output PATH writes CSV for every extension except .json and JSON for .json.
It prints the export result containing path and rowCount. Runtime export is
human-only; MCP has no export destination.

The status values are running, completed, cancelled, and failed. Status can
also contain rowCount, truncated, timestamps, cancellationRequested,
cancelReason, and a redacted error. Cancellation is best effort and does not
prove transaction rollback. Distinct result IDs, view revisions, typed
values, outcome-unknown cancellation, and progress events remain future API
work. Results expire 30 minutes after the later of query completion and the last page, stats, chart, profile or export request; status checks do not extend them. Released and expired results are freed at once.

The CLI is one-shot: live result handles belong to its process and are released
when the command finishes. Use MCP or the private service for status, cancel
and repeated paging within a persistent host session.

## MCP and private service

### mcp serve

    dbeagle mcp serve

MCP uses the official TypeScript SDK over stdio and starts the runtime in
agent mode. It exposes dbeagle_connections, dbeagle_catalogs,
dbeagle_schemas, dbeagle_tables, dbeagle_describe, dbeagle_search,
dbeagle_query, dbeagle_status, dbeagle_result, dbeagle_cancel, and
dbeagle_release. Query input is at most 100000 characters, maxRows defaults
to 100 and is capped at 1000, timeout defaults to 30 seconds and is capped at
60, and response JSON is capped at 256 KiB. Writes, profile/session
mutations, and exports are rejected.

### mcp config

    dbeagle mcp config --client codex
    dbeagle mcp config --client claude
    dbeagle mcp config --client cursor
    dbeagle mcp config --client vscode

The generator uses process.execPath and an absolute root/dist/cli.js path.
Codex receives a TOML-shaped mcp_servers.dbeagle block. Claude and Cursor
receive mcpServers JSON; VS Code receives servers JSON with type stdio. The
generated output is source-verified; supported client versions and timeout
behavior remain unverified.

### serve --stdio

    dbeagle serve --stdio

This private service is separate from MCP. It uses newline-delimited
JSON-RPC, protocol version 1, an 8 MiB request/response limit, bounded
concurrency, and supervised shutdown. VS Code and compatible clients use this service in a
private child process. A 10-second protocol handshake is enforced by the
runtime client. Streamable HTTP is deferred.

#### Wide pages and large results

`system.info` lists `result.boundedPages` when the following are available.

- `result.page` takes `maxBytes`. The reply then stays below it: it has as many
  of the requested rows as fit, `more` is true if some are missing (ask again
  from the row after the last), and `clipped` lists the cells that hold only the
  first 1 KB of a long value: {row (in this page), column, bytes, source}.
  Without `maxBytes` nothing is shortened, and a reply over 8 MiB is an error.
- `result.cell` {queryId, column, row, start?} returns {text, bytes, next?}: a
  part of at most 1 MiB of one value. `row` is the `source` of a clipped cell
  (arrival order, whatever the sort), `start` is 0 and then `next`. Nested values
  are their JSON text.
- `result.columnProfile` takes `clip: true` to shorten long values the same way,
  with `bytes` and `source`. A filter can name such a value by its row:
  {operator: "in", value: [], sameAs: [source]}.

The results of one process may take 4 GiB, counted as JSON. About 128 MiB of
that stays in memory and the rest goes to unnamed temporary files, which vanish
with the result or the process and always leave 2 GiB of the disk free.
`DBEAGLE_RESULT_MEMORY_MB` and `DBEAGLE_RESULT_DISK_MB` change the two limits;
with a disk limit of 0, results stay in memory and are limited to 256 MiB.
`result.stats` reports `memoryBytes`, `diskBytes` and `storage`. Files are made
in `TMPDIR`, readable by the user only, and are not encrypted.

#### SQL suggestions (private service only)

`system.info` lists the `sql.suggest` capability when the SQL parser bundle has
the suggestion engine; MCP (agent mode) has neither method.

- `sql.suggest` {connectionId, sql, offset, explicit?, limit? (1-200, default
  50), waitMs? (0-2000, default 0)} returns {replaceStart, replaceEnd, context,
  items, truncated, pending}. Offsets are UTF-16 code units. It answers from the
  cache and starts background loads for what is missing; `pending` means asking
  again can give more. With `waitMs` it first waits for one of those loads, at
  most that long; only the newest 8 waiting requests are held. Database
  problems never make it fail.
- `metadata.invalidate` {connectionId} returns {invalidated: true} and drops the
  cached names and failure back-off. Call it when the user refreshes.

Loads: one per scope, at most two per connection, fewer when user queries need
the pool. Names are fresh for 5 minutes, then served while one reload runs.
Failures back off from 5 seconds to 5 minutes. A load that has not answered
after 30 seconds (or the connection timeout, if shorter) counts as failed.
Disconnecting, saving, removing or changing a connection drops its cache. A
list of 10,000 tables may have been cut and sets `truncated`.

## Packaging and integration

    npm run package:cli

The packager creates a platform-specific bundled-Node archive and checksum
after build:release. CI now builds CLI archives for Linux x64, macOS Intel,
macOS Apple Silicon, and Windows x64. Local all-five live-query, exact-value,
and packaged-archive checks pass. Clean-machine installation, published
artifact verification, and client interoperability remain release gates.

The commercial desktop client is maintained separately in [prasaddpathak/dbeagle-app](https://github.com/prasaddpathak/dbeagle-app) and consumes these versioned runtime artifacts. Desktop packaging and distribution are not release responsibilities of this repository. VS Code host smoke covers four checks on VS Code 1.136.1; remote
host packaging still needs explicit validation.

## Exit codes and release gates

Current process behavior is exit 0 on success, exit 1 on parse/validation or
runtime errors and failed connection tests, and exit 130 after query
cancellation. Broken stdout pipes exit successfully. 

The first headless release requires all five drivers, explicit profile
opt-in, read-only agent policy, bounded rows/bytes, typed-value fidelity,
cancellation/release, restart cleanup, credential failures, and the supported
client interoperability matrix. Driver rewrites, ODBC/ADBC, typed CLI
parameters, and updater work are deferred.

## References

- [Implementation checklist](./IMPLEMENTATION.md)
- [Architecture proposal](./research/architecture-proposal.md)
- [CLI/MCP research](./research/cli-mcp-research.md)
- [Driver and data research](./research/driver-and-data-research.md)
- [Desktop runtime boundary](./DESKTOP_INTEGRATION.md)
