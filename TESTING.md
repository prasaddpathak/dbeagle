# DBeagle Testing

## Automated Gates

The repository treats the following commands as the V1 validation baseline:

- `npm run lint`
- `npm run typecheck`
- `cargo test --workspace`
- `npm run test:coverage`
- `npm run build`

CI runs the five non-benchmark commands above.

`src/query/parameterProtocol.ts` is intentionally excluded from coverage because it is a type-only message contract.

## Coverage Policy

Vitest coverage is enabled through `@vitest/coverage-v8` and enforced in CI for the unit-testable core modules that the current suite exercises directly:

- configuration and connection-form helpers
- driver and loader modules
- query execution orchestration
- result chart/page sizing helpers
- result-session lifecycle and export flows
- results webview state and event helpers
- connection webview render/validation helpers

Benchmarks are still available locally through `npm run bench:rust`.

Current thresholds:

- Statements: 70%
- Branches: 55%
- Functions: 70%
- Lines: 70%

## What We Test

### TypeScript / Vitest

- configuration loading
- driver registry and driver-manager behavior
- query execution flow, read-only enforcement, diagnostics, truncation, and history
- result-session lifecycle cleanup, export behavior, and active-session routing
- results webview state transitions and browser-side event/message resolution
- connection-form parsing and browser-side validation/render helpers
- strict inbound webview message validation for connection, parameter, and result views
- exact module-loader behavior for native binaries and the SQL parser

### Rust / Cargo

- result-store ingest, paging, search filtering, sort/filter view building, chart shaping, and export paths
- parser read-only checks, splitting, formatting, and completion context
- benchmark thresholds for critical native and parser hot paths

## Benchmark Budgets

`npm run bench:rust` checks Criterion output against the current budgets when you run it locally:

| Benchmark | Limit |
| --- | --- |
| `ingest_100k_rows` | 200ms |
| `sort_100k_rows_single_column` | 200ms |
| `filter_100k_rows_regex` | 100ms |
| `export_csv_100k_rows` | 400ms |
| `parse_complex_query` | 50ms |
| `read_only_complex_query` | 50ms |

If any threshold fails, treat it as a release blocker.

## Manual Checks

Automated tests do not replace the basic manual pass before cutting a VSIX:

- add, edit, duplicate, and connect Trino, PostgreSQL, MySQL, SQL Server, and Vertica connections
- run a multi-statement query from an editor
- verify completion, outline, and diagnostics behavior in `sql`, `trino`, `postgres`, `mysql`, `mssql`, and Vertica-backed generic `sql` editors
- verify mutation blocking in read-only mode
- verify metadata failures surface clear errors instead of silently degrading
- verify `resultGrid.maxRows` truncates with a clear session message
- detach a result view, close the source document, and confirm the detached session survives until the panel closes
- export CSV, JSON, and chart PNG from a finalized result

## Local Targets

`test/local/` contains the reproducible Trino, PostgreSQL, MySQL, Vertica, and SQL Server setups used for manual extension checks:

- `npm run test:local:up`
- `npm run test:local:seed`
- `npm run test:local:down`
- `npm run test:local:trino:up`
- `npm run test:local:trino:seed`
- `npm run test:local:trino:down`
- `npm run test:local:postgres:up`
- `npm run test:local:postgres:seed`
- `npm run test:local:postgres:down`
- `npm run test:local:vertica:up`
- `npm run test:local:vertica:seed`
- `npm run test:local:vertica:down`
- `npm run test:local:mysql:up`
- `npm run test:local:mysql:seed`
- `npm run test:local:mysql:down`
- `npm run test:local:mssql:up`
- `npm run test:local:mssql:seed`
- `npm run test:local:mssql:down`
