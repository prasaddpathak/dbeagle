# DBeagle Roadmap

This roadmap is kept as repo truth for the unreleased V1 branch. Checked items reflect what is already implemented in the current tree.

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
- [x] Wrap `sqlparser-rs` for ANSI SQL and Trino dialects
- [x] Expose `parse_sql`, `completion_context`, `check_read_only`, `format_sql`, and `split_statements`
- [x] Bundle the `.wasm` output with the extension
- [x] Keep the parser crate platform-independent

### 1.4 CI/CD + Cross-Compilation

- [x] Add GitHub Actions CI for lint, typecheck, Rust tests, and Vitest
- [x] Add a release workflow for the currently shipped VSIX targets
- [x] Package platform-specific VSIX builds in CI
- [ ] Build the WASM parser once and include it in all VSIX artifacts
- [x] Use a performance-oriented Cargo release profile
- [x] Add local benchmark budget checks for pre-push verification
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
- [x] Fail loudly on connection/runtime errors instead of retrying with compatibility behavior
- [x] Emit connection status events for UI updates

### 1.8 Connection Tree View (Sidebar)

- [x] Implement `TreeDataProvider` with lazy child loading
- [x] Support nodes for connection, catalog, schema, table/view, and column
- [x] Add context menus by node type
- [x] Add distinct icons for node type and connection state
- [x] Show inline data types on column nodes
- [x] Support click-to-preview for tables with `SELECT * ... LIMIT 100`

### 1.8.1 Multi-Driver Groundwork

- [x] Generalize `ConnectionDriverId` and the shared driver descriptor layer
- [x] Preserve saved non-Trino configs that already use the current discriminated storage shape
- [x] Derive parser dialect and editor language registrations from driver descriptors instead of hardcoding Trino
- [x] Add a second shipped driver as the proving implementation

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
- [x] Keep the shared form model driver-aware while shipping only the Trino form in Phase 1
- [x] Add advanced headers, properties, and timeout configuration

## Phase 2: Query Authoring + Core UX

### 2.1 SQL Autocomplete + Hinting (WASM-Powered)

- [x] Register a `CompletionItemProvider` for SQL
- [x] Use debounced calls to `completion_context()`
- [x] Add keyword completions
- [x] Add Trino-specific function completions
- [x] Add table completions from schema metadata
- [x] Add column completions from schema metadata
- [x] Add schema-qualified completions
- [x] Use `.` as the trigger character
- [x] Show completion details with data type and table information

### 2.2 Context-Aware Metadata Scope

- [x] Suggest tables after `FROM` and `JOIN`
- [x] Suggest columns after `SELECT`, `WHERE`, and `ON`
- [x] Suggest children after `.`
- [x] Avoid suggestions after `AS`
- [x] Track aliases from the parsed AST
- [x] Debounce metadata fetches
- [x] Let users select the schemas that are active for a connection
- [x] Only show selected schemas in the connection tree and related metadata surfaces

Note: SQL completion context and candidate generation now run in the WASM parser crate; TypeScript keeps scoped metadata snapshots warm, syncs them into WASM, and maps the returned suggestions into VS Code items. The remaining schema-scope reuse work now sits with Phase 3 multi-driver hardening so it lands consistently across future engines rather than as a Trino-only refinement. Hover is still intentionally deferred until it can provide clearer value than the current lightweight experiments.

### 2.3 Query Outline

- [x] Build a Rust-backed outline for statements and CTEs in the active SQL file
- [x] Scope the outline to the currently opened file and refresh it as edits land
- [x] Surface the outline in the left navigation panel with jump-to-section navigation

### 2.4 SQL Scratch Workspace

- [x] Implement scratch SQL files stored outside the current repo and git diff surface
- [x] Make scratches reusable across projects while remaining local-first
- [x] Add commands to create, reopen, and organize recent scratches

### 2.5 Parameterized Queries

- [x] Add a dockable parameter view for `$name` SQL placeholders
- [x] Resolve parameterized queries in memory before execution
- [ ] Revisit query history and saved query assets after the scratch workflow settles

### 2.6 Result View Polish

- [x] Freeze headers and row index during scroll

## Phase 3: Driver Expansion + Metadata Foundation

### 3.0 Multi-Driver Core Hardening

- [x] Add typed connection settings and validation helpers for `postgres`, `mysql`, and `mssql` instead of treating non-Trino settings as generic records
- [x] Unlock the shared connection form for multiple shipped drivers while keeping driver-specific advanced fields explicit
- [x] Register multiple runtime drivers in extension bootstrap and keep driver-specific health checks and messaging
- [x] Move identifier quoting, table preview SQL, and bounded-query wrapping behind driver-owned helpers instead of hardcoding Trino/ANSI assumptions
- [ ] Normalize timeout, cancellation, pooling, and metadata-loading behavior across drivers without hiding engine-specific failure modes
- [x] Decide and document the shared namespace model for engines that differ on `catalog`, `database`, and `schema`
- [ ] Reuse schema selection consistently in autocomplete, metadata search, and all driver introspection flows

Note: The completed Phase 3.0 items now back five shipped runtimes: Trino, PostgreSQL, MySQL, SQL Server, and Vertica.

### 3.1 PostgreSQL Driver

- [x] Implement using `pg` plus `pg-cursor` for paged streaming
- [x] Use `pg.Pool`
- [x] Add SSL/TLS support
- [x] Add cancellation and timeout handling that map cleanly into the shared driver contract
- [x] Add schema introspection via `information_schema` for the shared tree and completion layers
- [x] Map PostgreSQL database/schema defaults into the shared metadata model

Note: The original plan called for `information_schema` plus `pg_catalog` introspection. The shipped Phase 3.1 implementation only needed `information_schema` for the shared metadata model; richer `pg_catalog` coverage can be added later if PostgreSQL-specific browsing needs it.

### 3.2 MySQL Driver

- [x] Implement using `mysql2`
- [x] Add connection pooling
- [x] Add SSL support
- [x] Spike and lock the paged-streaming approach before promising parity with Trino/PostgreSQL
- [x] Add schema introspection via `information_schema`
- [x] Decide how MySQL database names map into the shared metadata tree and schema-scope UX

### 3.3 SQL Server Driver

- [x] Implement using `tedious`
- [x] Add encrypted/TLS connections
- [x] Support row-event streaming with pause/resume, per-request timeouts, and cancellation
- [x] Model database/schema/object introspection for the shared tree and completion layers
- [x] Account for SQL Server driver request-concurrency limits in the runtime/pooling strategy

Note: The shipped Phase 3.3 implementation uses `tedious` row events plus request `pause()` / `resume()` internally, while the shared DBeagle driver contract continues to expose paged async-iterator result pages.

### 3.4 Vertica Driver

- [x] Implement using `vertica-nodejs`
- [x] Add pooled client lifecycle, cancellation, and timeout handling that fit the shared driver contract
- [x] Add schema introspection via `v_catalog` for the shared tree and completion layers
- [x] Map Vertica database/schema defaults into the shared metadata model
- [x] Add a Vertica parser dialect path that currently reuses the PostgreSQL grammar until `sqlparser-rs` ships native Vertica support

Note: The shipped Phase 3.4 parser path intentionally maps Vertica to the PostgreSQL parser grammar internally because the current `sqlparser-rs` release does not yet expose a native Vertica dialect.

### 3.5 Local Driver Test Matrix

- [x] Add a reproducible local PostgreSQL target under `test/local/`
- [x] Add reproducible local targets for MySQL and SQL Server under `test/local/`
- [x] Add a reproducible local Vertica target under `test/local/`
- [x] Add unit coverage for multi-driver connection parsing, form flows, registry bootstrap, and preview-SQL generation
- [x] Add manual smoke checks for connect, browse, preview, run query, cancel, and completion in each shipped driver
- [x] Keep driver rollout gated on the existing lint, typecheck, Rust, Vitest, and build baseline
 
Note: The shared local matrix now covers Trino, PostgreSQL, MySQL, SQL Server, and Vertica. The MySQL target landed during Phase 3.2; later work completed the remaining local-target gaps and aligned the smoke matrix across all shipped drivers.
The completion work for Phase 3.5 now also includes the driver-by-driver smoke matrix in `TESTING.md`, matching seed/query guidance in `test/local/README.md`, broader multi-driver Vitest coverage, and a shared `npm run test:baseline` gate that CI uses directly.

## Phase 4: Query Intelligence + AI Workflows

### 4.1 Query Plan + Explain Workflows

- [ ] Fetch query plans in database-native form when supported by the active driver
- [ ] Copy query plans as markdown with enough statement context for AI analysis
- [ ] Add EXPLAIN and EXPLAIN ANALYZE visualization
- [ ] Normalize plan capture behind the driver abstraction without hiding DB-specific detail

### 4.2 Metadata Search Across Tables

- [ ] Add Rust-backed quick search for columns across the active database
- [ ] Respect selected schemas and active connection scope to avoid noisy matches
- [ ] Return table, schema, and data-type metadata in search results
- [ ] Keep search interactive on large catalogs by reusing cached metadata where possible

### 4.3 AI-Friendly Result Capture

- [ ] Add single-click copy for top 10 / top 100 rows plus the query text and source file name
- [ ] Provide markdown-first copy formats that are easy to paste into AI tools
- [ ] Preserve column names, ordering, truncation markers, and connection context
- [ ] Keep capture flows read-only and safe for partially streamed results

## Phase 5: Runtime Hardening + Concurrent Sessions

### 5.1 Memory + Performance Guardrails

- [ ] Add memory benchmarks for the Rust result store and streaming pipeline
- [ ] Benchmark large result materialization, export, chart aggregation, and cancellation paths
- [ ] Benchmark metadata-cache and search memory usage on large catalogs
- [ ] Benchmark multi-session memory overhead before broadening concurrent workloads
- [ ] Gate pull requests on memory regression thresholds once baselines stabilize

### 5.2 Multi-Session / Multi-Connection Runtime

- [ ] Open, maintain, and query against multiple live connections in parallel
- [ ] Bind execution state, cancellation, results, and status UI to the correct session
- [ ] Preserve per-session catalog/schema context and reconnect behavior independently
- [ ] Persist schema-selection profiles without adding noise to other workspaces

### 5.3 Multi-Result Surfaces

- [ ] Support multiple result sets per editor session within the result view
- [ ] Add multiple result tabs

## Phase 6: Result Exploration + Export

### 6.1 Advanced Result Grid

- [ ] Add virtual scrolling
- [ ] Add richer numeric and timestamp filters
- [ ] Add pinned columns
- [ ] Add result diffing
- [ ] Add transpose view

### 6.2 Advanced Charting

- [ ] Add histogram and distribution charts
- [ ] Add heatmaps
- [ ] Add zoomable time series charts
- [ ] Add chart annotations and labels
- [ ] Add multi-series charts
- [ ] Save chart configurations per query

### 6.3 Data Export

- [ ] Export to CSV, JSON, SQL INSERT, and Excel
- [ ] Export entire tables without being memory-bound
- [ ] Copy results as markdown tables
- [ ] Export charts as SVG and PNG
- [ ] Add Apache Arrow and Parquet export

## Phase 7: Connectivity + Additional Drivers

### 7.1 Connection Features

- [ ] Add SSH tunnel support
- [ ] Add connection groups and folders
- [ ] Support connection config import/export
- [ ] Support workspace-specific connections
- [ ] Add Kerberos for Trino

### 7.2 Additional Drivers

- [ ] Add SQLite via `better-sqlite3`
- [ ] Add ClickHouse via `@clickhouse/client`
- [ ] Add DuckDB via `duckdb`
- [ ] Add a generic ODBC connector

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
2.1  SQL autocomplete + hinting
2.2  Context-aware metadata scope
2.3  Query outline
2.4  SQL scratch workspace
2.5  Parameterized queries
2.6  Result view polish

Phase 3:
3.0  Multi-driver core hardening
3.1  PostgreSQL driver
3.2  MySQL driver
3.3  SQL Server driver
3.4  Vertica driver
3.5  Local driver test matrix

Phase 4:
4.1  Query plan + explain workflows
4.2  Metadata search across tables
4.3  AI-friendly result capture

Phase 5:
5.1  Memory + performance guardrails
5.2  Multi-session / multi-connection runtime
5.3  Multi-result surfaces

Phase 6:
6.1  Advanced result grid
6.2  Advanced charting
6.3  Data export

Phase 7:
7.1  Connection features
7.2  Additional drivers
```

## Open Questions / Future Considerations

- Notebook support through a DBeagle notebook format
- ERD visualization from schema metadata
- Quick data preview on tree hover
- Shared metadata hierarchy for engines that do not naturally expose `catalog.schema.table`
- Live query-session catalog/schema context tracking after `USE` or equivalent session-changing statements
- Marketplace release process and changelog automation
- Degree of read-only enforcement configurability
- Arrow IPC as an alternative to MessagePack in later phases
- DuckDB as a local analytical sidecar
