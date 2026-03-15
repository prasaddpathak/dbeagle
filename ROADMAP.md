# DBeagle Roadmap

All tasks are intentionally reset to unchecked so this document can serve as a clean planning baseline.

## Phase 1: Foundation + Rust Core + Trino (MVP)

### 1.1 Extension Scaffold + Build System

- [x] Initialize the VS Code extension with TypeScript
- [x] Configure esbuild bundling for the extension host and webview entry points
- [x] Set up `package.json` contribution points
- [x] Add commands for connect, disconnect, run query, and refresh schema
- [x] Add keybindings, including Ctrl/Cmd+Enter for query execution
- [x] Add configuration settings
- [x] Set up lazy activation events

### 1.2 Rust Native Core (napi-rs)

- [x] Initialize the Cargo workspace with the `native/` crate
- [x] Configure napi-rs with `@napi-rs/cli`
- [x] Implement `ResultStore` as columnar in-memory storage
- [x] Add a streaming builder or append/finalize path so results can materialize incrementally
- [x] Add page retrieval, counting, export, aggregate, and search APIs
- [x] Use MessagePack between JS and Rust
- [x] Use Rayon for parallel sort/filter
- [x] Add release and debug native build scripts
- [x] Add the TypeScript native binding wrapper
- [x] Fail loudly if the native module cannot load

### 1.3 SQL Parser (WASM - sqlparser-rs)

- [x] Initialize `crates/sql-parser/` with `wasm-pack`
- [x] Wrap `sqlparser-rs` for ANSI SQL and Trino/Presto dialects
- [x] Expose `parse_sql`, `completion_context`, `check_read_only`, `format_sql`, and `split_statements`
- [x] Bundle the `.wasm` output with the extension
- [x] Keep the parser crate platform-independent

### 1.4 CI/CD + Cross-Compilation

- [ ] Add GitHub Actions CI for lint, typecheck, Rust tests, Rust benchmarks, and Vitest
- [ ] Add a release workflow with cross-compilation targets for macOS, Linux, and Windows
- [ ] Package platform-specific VSIX builds in CI
- [ ] Build the WASM parser once and include it in all VSIX artifacts
- [x] Use a performance-oriented Cargo release profile
- [ ] Gate pull requests on benchmark regressions
- [ ] Publish platform-specific VSIXs to the VS Code Marketplace

### 1.5 Driver Abstraction Layer

- [x] Define the `DatabaseDriver` interface
- [x] Define connection, result, and result-page types
- [x] Separate small bounded queries from streamed user queries
- [x] Keep the driver layer read-only
- [x] Ensure raw driver rows feed directly into Rust after retrieval

### 1.6 Trino Driver Implementation

- [x] Implement the Trino driver using `trino-client`
- [x] Support HTTP and HTTPS connections
- [x] Support basic auth, no auth, and custom headers
- [x] Stream query results with async iteration
- [x] Support query cancellation
- [x] Add schema introspection through `information_schema`
- [x] Add connection health checks
- [x] Reuse connections with HTTP keep-alive
- [x] Support configurable query timeouts

### 1.7 Connection Manager

- [x] Store connection configs in VS Code settings
- [x] Store passwords in `ExtensionContext.secrets`
- [x] Support add, edit, remove, and duplicate connection flows
- [x] Test connections before saving
- [x] Track active connection state
- [x] Auto-reconnect on transient failures
- [x] Emit connection status events for UI updates

### 1.8 Connection Tree View (Sidebar)

- [x] Implement `TreeDataProvider` with lazy child loading
- [x] Support nodes for connection, catalog, schema, table/view, and column
- [x] Add context menus by node type
- [x] Add distinct icons for node type and connection state
- [x] Show inline data types on column nodes
- [x] Support click-to-preview for tables with `SELECT * ... LIMIT 100`

### 1.9 Query Execution

- [x] Run SQL from the active editor
- [x] Run selected text when a selection exists
- [x] Support multi-statement execution through WASM splitting
- [x] Validate read-only SQL before execution
- [x] Show progress during execution
- [x] Support query cancellation
- [x] Display execution time
- [x] Highlight parse and execution errors with line/column information
- [x] Record query history metadata
- [ ] Use the planned pipeline:
  - [x] Validate SQL for read-only safety
  - [x] Create a streaming Rust result builder
  - [x] Stream pages from the driver directly into Rust
  - [x] Render the first page as soon as `pageSize` rows are materialized
  - [x] Keep the result view in a visible streaming state with live progress and cancel support
  - [ ] Finalize the store on completion, then enable full sort/filter/export/charting actions

### 1.10 Result View (Editor-Adjacent Grid)

- [x] Register a bottom-panel `WebviewViewProvider`
- [x] Maintain per-editor result state
- [x] Add a detach flow into a `WebviewPanel`
- [x] Treat the panel as an editor-adjacent result surface, not literal inline editor content
- [x] Show tabular results
- [x] Show a clear streaming / partial-results state while the query is still materializing
- [x] Show data-type-aware column headers
- [x] Add page-based navigation
- [x] Add column sorting
- [x] Add per-column filtering
- [x] Add column resizing
- [x] Add copy support
- [x] Add distinct NULL styling
- [x] Show row count and execution time
- [x] Export current results as CSV and JSON
- [x] Support keyboard navigation
- [x] Add in-result search

### 1.11 Basic Charting

- [x] Add a chart/grid toggle
- [x] Auto-detect chart-friendly columns
- [x] Support bar, line, pie, and scatter charts
- [x] Use `Chart.js` for MVP chart rendering
- [x] Feed charts with aggregated or otherwise bounded data from Rust
- [x] Let users map X and Y columns
- [x] Export charts as PNG
- [x] Respect VS Code themes
- [x] Use Rust aggregations as the chart data source
- [x] Enable full chart interactions only after the query result has finalized

### 1.12 Status Bar

- [x] Show the active connection
- [x] Show the configured default catalog and schema context
- [x] Support click-to-switch active connection
- [x] Show query execution state

### 1.13 Connection Form (Webview)

- [x] Add a clean form for connection configuration
- [x] Support name, host, port, catalog, schema, user, password, and SSL fields
- [x] Add a test-connection action
- [x] Add save and save-and-connect flows
- [x] Keep driver selection limited to Trino in Phase 1
- [x] Add advanced headers, properties, and timeout configuration

## Phase 2: IntelliSense + Polish

### 2.1 SQL Autocomplete (WASM-Powered)

- [ ] Register a `CompletionItemProvider` for SQL
- [ ] Use debounced calls to `completion_context()`
- [ ] Add keyword completions
- [ ] Add Trino-specific function completions
- [ ] Add table completions from schema metadata
- [ ] Add column completions from schema metadata
- [ ] Add schema-qualified completions
- [ ] Use `.` as the trigger character
- [ ] Show completion details with type and table information

### 2.2 Context-Aware Completions

- [ ] Suggest tables after `FROM` and `JOIN`
- [ ] Suggest columns after `SELECT`, `WHERE`, and `ON`
- [ ] Suggest children after `.`
- [ ] Avoid suggestions after `AS`
- [ ] Track aliases from the parsed AST
- [ ] Debounce metadata fetches

### 2.3 Hover Provider

- [ ] Show table metadata on table hover
- [ ] Show column metadata on column hover
- [ ] Show syntax help on keyword hover

### 2.4 SQL Formatting (WASM-Powered)

- [ ] Add SQL pretty-printing through `format_sql()`
- [ ] Expose formatting as a command
- [ ] Support formatting on save
- [ ] Respect user indentation preferences
- [ ] Keep formatting dialect-aware

### 2.5 Query History Panel

- [ ] Add a dedicated query history view

## Phase 3: Additional Drivers + Advanced Features

### 3.1 PostgreSQL Driver

- [ ] Implement using `pg`
- [ ] Use `pg.Pool`
- [ ] Add SSL/TLS support
- [ ] Add schema introspection via `information_schema` and `pg_catalog`

### 3.2 MySQL Driver

- [ ] Implement using `mysql2`
- [ ] Add connection pooling
- [ ] Add SSL support
- [ ] Add schema introspection via `information_schema`

### 3.3 Additional Drivers

- [ ] Add SQL Server via `tedious`
- [ ] Add SQLite via `better-sqlite3`
- [ ] Add ClickHouse via `@clickhouse/client`
- [ ] Add DuckDB via `duckdb`
- [ ] Add a generic ODBC connector

### 3.4 Advanced Result Grid

- [ ] Add virtual scrolling
- [ ] Add richer numeric and timestamp filters
- [ ] Add pinned columns
- [ ] Add multiple result tabs
- [ ] Add result diffing
- [ ] Add transpose view

### 3.5 Advanced Charting

- [ ] Add histogram and distribution charts
- [ ] Add heatmaps
- [ ] Add zoomable time series charts
- [ ] Add chart annotations and labels
- [ ] Add multi-series charts
- [ ] Save chart configurations per query

### 3.6 Data Export

- [ ] Export to CSV, JSON, SQL INSERT, and Excel
- [ ] Export entire tables without being memory-bound
- [ ] Copy results as markdown tables
- [ ] Export charts as SVG and PNG
- [ ] Add Apache Arrow and Parquet export

### 3.7 Connection Features

- [ ] Add SSH tunnel support
- [ ] Add connection groups and folders
- [ ] Support connection config import/export
- [ ] Support workspace-specific connections
- [ ] Add Kerberos for Trino

### 3.8 Query Features

- [ ] Add saved queries and snippets
- [ ] Add parameterized query prompts
- [ ] Add EXPLAIN and EXPLAIN ANALYZE visualization
- [ ] Support multiple result sets per editor session within the result view

## Implementation Order

```text
Phase 1 (MVP - Read-Only Trino Explorer with Rust Core):
1.1  Extension scaffold + esbuild + package.json
1.2  Rust native core (napi-rs ResultStore, sort, filter)
1.3  SQL parser WASM (sqlparser-rs, validate, split)
1.4  CI/CD + cross-compilation pipeline
1.5  Driver interface definition
1.6  Trino driver implementation
1.7  Connection manager + secret storage
1.8  Connection tree view
1.9  Query execution
1.10 Result view
1.11 Basic charting
1.12 Status bar
1.13 Connection form

Phase 2:
2.1  SQL autocomplete
2.2  Context-aware completions
2.3  Hover provider
2.4  SQL formatting
2.5  Query history

Phase 3:
3.1  PostgreSQL driver
3.2  MySQL driver
3.3  Additional drivers
3.4  Advanced result grid
3.5  Advanced charting
3.6  Data export
3.7  Connection features
3.8  Query features
```

## Open Questions / Future Considerations

- Notebook support through a DBeagle notebook format
- ERD visualization from schema metadata
- Quick data preview on tree hover
- Live query-session catalog/schema context tracking after `USE` or equivalent session-changing statements
- Multi-connection query execution and diffing
- Marketplace release process and changelog automation
- Degree of read-only enforcement configurability
- Shared workspace connections and saved queries
- Arrow IPC as an alternative to MessagePack in later phases
- DuckDB as a local analytical sidecar
