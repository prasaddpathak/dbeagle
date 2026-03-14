# DBeagle Design

## Vision

A fast, lightweight VS Code extension for read-only database exploration and querying. Inspired by DataGrip's design principles and DBeaver's simplicity, but even simpler. Performance-first, zero bloat.

**Name:** DBeagle (a Beagle sniffing out your data)

**Scope:** Read-only. Query, explore, sort, filter, chart. No writes, no DDL, no data modification. This is a data exploration tool, not a database admin tool.

**Performance edge:** A hybrid TypeScript + Rust architecture. TypeScript handles the VS Code integration layer, while Rust handles the computational hot path for sorting, filtering, exporting, and SQL parsing. Most VS Code database extensions are pure JavaScript and hit a wall at around 50K rows. DBeagle is intended to handle 500K+ rows without breaking a sweat.

## Design Principles

1. **Performance is non-negotiable**: Sub-100ms activation, lazy everything, stream results, and use Rust-powered data operations where it matters.
2. **Zero friction**: Connect and query in under 30 seconds from install.
3. **Read-only by design**: Query, explore, visualize. No writes, no accidents.
4. **Editor-adjacent results**: Results should stay anchored to the active query workflow without pretending they are literal in-editor cells.
5. **Native feel**: Lean on VS Code's native UI patterns instead of fighting them.
6. **No JVM dependency**: TypeScript + Rust only. No Java, no Python, no external runtimes.
7. **Progressive disclosure**: Simple by default, powerful when needed.

## Architecture Overview

```text
+---------------------+    +------------------------------------------+
| Activity Bar        |    | VS Code Host                             |
| (Tree Views)        |    |                                          |
|                     |    | +--------------------------------------+ |
|                     |    | | Editor Area                          | |
|                     |    | |  SQL Query                           | |
|                     |    | +--------------------------------------+ |
|                     |    | +--------------------------------------+ |
|                     |    | | Result View (Bottom Panel)           | |
|                     |    | |  Grid                                | |
|                     |    | |  + Charts                            | |
|                     |    | +--------------------------------------+ |
|                     |    | +-------------------+                   |
|                     |    | | Status Bar        |                   |
|                     |    | | (Conn Info)       |                   |
|                     |    | +-------------------+                   |
+---------------------+    +------------------------------------------+
```

```text
+-------------------------------------------------------------------+
| DBeagle Extension (TypeScript)                                    |
|                                                                   |
|  +--------------------------+  +-------------------------------+   |
|  | Connection Manager       |  | Query Manager (read-only)     |   |
|  | - pool/lifecycle         |  | - execute/cancel/stream       |   |
|  +--------------------------+  +-------------------------------+   |
|                                                                   |
|  Driver Abstraction Layer                                          |
|  +--------+ +----+ +------+ +--------+                            |
|  | Trino  | | PG | | MySQL| | Future |                            |
|  +--------+ +----+ +------+ +--------+                            |
|                                                                   |
|  Rust Performance Layer (napi-rs)                                  |
|  +----------------------+   +----------------------+              |
|  | Result Engine        |   | Exporter             |              |
|  | - sort               |   | - CSV                |              |
|  | - filter             |   | - JSON               |              |
|  | - aggregate          |   | - stream             |              |
|  | - paginate           |   | - Arrow              |              |
|  +----------------------+   +----------------------+              |
|                                                                   |
|  +-------------------------------------------------------------+  |
|  | SQL Parser (WASM - sqlparser-rs)                            |  |
|  | - parse / validate / complete / format                      |  |
|  | (separate crate, single .wasm for all platforms)            |  |
|  +-------------------------------------------------------------+  |
|                                                                   |
|  +----------------------+   +---------------------------+         |
|  | Cache Manager        |   | IntelliSense Provider     |         |
|  | - schema meta        |   | - completions / hover     |         |
|  +----------------------+   +---------------------------+         |
+-------------------------------------------------------------------+
```

## Data Flow

```text
Query Results (from DB)
    |
    v
TypeScript: receive streamed pages from driver
    |
    v
Rust (napi-rs): append pages into a Streaming ResultStore
    |-- MessagePack-encoded page from JS
    |-- append-only ingest into columnar storage
    |
    |-- once pageSize rows exist: get_page(0, pageSize) -> first render
    |-- while streaming: expose row count + progress state
    |-- on completion: finalize store for full sort/filter/export/charting
    |
    | (page data returned as MessagePack Buffer)
    v
TypeScript: decode page, send to result webview via postMessage
    |
    v
Webview: render result view / chart
```

## Project Structure

```text
dbeagle/
- src/
  - extension.ts
  - drivers/
    - interfaces.ts
    - trino.ts
    - postgres.ts
    - mysql.ts
  - managers/
    - connectionManager.ts
    - queryManager.ts
    - cacheManager.ts
  - providers/
    - connectionTreeProvider.ts
    - completionProvider.ts
    - hoverProvider.ts
  - views/
    - resultViewProvider.ts
    - resultPanel.ts
    - resultRenderer.ts
    - connectionForm.ts
  - utils/
    - nativeBinding.ts
    - formatter.ts
    - chartRenderer.ts
- native/
  - Cargo.toml
  - src/
    - lib.rs
    - result_store.rs
    - sort.rs
    - filter.rs
    - export.rs
    - aggregate.rs
    - types.rs
  - build.rs
- crates/
  - sql-parser/
    - Cargo.toml
    - src/
      - lib.rs
      - parse.rs
      - complete.rs
      - validate.rs
      - format.rs
    - pkg/
      - sql_parser_bg.wasm
      - sql_parser.js
- webview/
  - results/
    - index.html
    - results.ts
    - results.css
    - chart.ts
    - toolbar.ts
  - connection/
    - index.html
    - connection.ts
    - connection.css
- syntaxes/
  - trino-sql.tmLanguage.json
- resources/
  - icons/
- test/
  - unit/
  - integration/
  - bench/
- .github/
  - workflows/
    - ci.yml
    - release.yml
- package.json
- tsconfig.json
- .vscodeignore
- esbuild.mjs
- .cargo/
  - config.toml
```

## Core Interfaces

### Driver Contract

```ts
interface DatabaseDriver {
  connect(config: ConnectionConfig): Promise<Connection>;
  disconnect(connection: Connection): Promise<void>;
  testConnection(config: ConnectionConfig): Promise<boolean>;

  execute(connection: Connection, sql: string): Promise<QueryResult>;
  stream(connection: Connection, sql: string): AsyncIterable<QueryResultPage>;
  cancel(connection: Connection, queryId: string): Promise<void>;

  getCatalogs(connection: Connection): Promise<CatalogInfo[]>;
  getSchemas(connection: Connection, catalog: string): Promise<SchemaInfo[]>;
  getTables(connection: Connection, catalog: string, schema: string): Promise<TableInfo[]>;
  getColumns(
    connection: Connection,
    catalog: string,
    schema: string,
    table: string
  ): Promise<ColumnInfo[]>;

  getDriverName(): string;
  getSupportedFeatures(): DriverFeatures;
}
```

### Query and Connection Shapes

```ts
interface QueryResult {
  columns: ColumnMetadata[];
  rows: any[][];
  rowCount: number;
  executionTimeMs: number;
  queryId?: string;
  truncated: boolean;
}

interface QueryResultPage {
  columns: ColumnMetadata[];
  rows: any[][];
  pageNumber: number;
  isLast: boolean;
  stats?: QueryStats;
}

interface Connection {
  id: string;
  config: ConnectionConfig;
  connected: boolean;
}

interface ConnectionConfig {
  name: string;
  driver: string; // "trino" | "postgres" | "mysql"
  host: string;
  port: number;
  catalog?: string;
  schema?: string;
  user?: string;
  password?: string; // Runtime only, loaded from SecretStorage
  ssl?: boolean;
  properties?: Record<string, string>;
}
```

## Technical Decisions

### Hybrid Rust Architecture

Most VS Code database extensions are pure TypeScript or JavaScript. That creates a performance ceiling.

| Operation (100K rows) | Pure JS | Rust (napi-rs) | Speedup |
| --- | --- | --- | --- |
| Multi-column sort | ~800ms + GC stalls | ~80ms (Rayon parallel) | ~10x |
| Regex filter | ~200ms | ~20ms | ~10x |
| CSV export | ~2s (string alloc) | ~100ms (streaming I/O) | ~20x |
| SQL parse (autocomplete) | ~50ms (JS parser) | ~5ms (sqlparser-rs WASM) | ~10x |

The hybrid split is mainly about removing UI freezes and memory pressure in the hot path.

### Two Rust Compilation Targets

| Component | Target | Reason |
| --- | --- | --- |
| `native/` (`ResultStore`, sort, filter, export) | `napi-rs -> .node addon` | Needs multithreading, direct file I/O, and high-throughput data processing |
| `crates/sql-parser/` (parse, validate, format) | `wasm-pack -> .wasm` | Cross-platform distribution is simple, and text parsing payloads are small |

### Data Transfer Between JS and Rust

Preferred order:

1. **MessagePack via Buffer**: chosen for compact transfer and good encode/decode performance.
2. **SharedArrayBuffer**: attractive in theory, but risky across Electron versions and security constraints.
3. **JSON string**: rejected for size and speed reasons.

Once data is in Rust, sort/filter/page/export should stay in Rust until a page comes back to JS.

### Streaming Result Materialization

The MVP should not buffer an entire query result in JavaScript before anything is shown. That is simple to implement, but it creates the wrong performance profile for a tool that is explicitly performance-first.

Chosen direction:

1. Create a streaming Rust-side result builder when a query starts.
2. Forward each driver page into Rust immediately.
3. Render the first grid page as soon as enough rows have been materialized.
4. Keep the result view visibly marked as `streaming` while the query is still running.
5. Finalize the store when the query completes, then enable full-dataset sort, filter, export, and chart actions.

For MVP, this means partial visibility arrives early, but full-dataset operations are only considered authoritative after finalization. That keeps semantics clear and avoids misleading users with sorts or charts over incomplete data.

### Columnar Storage in Rust

```text
Row-oriented input:
Row 0: [id=1, name="Alice", age=30]
Row 1: [id=2, name="Bob",   age=25]
Row 2: [id=3, name="Carol", age=35]

Column-oriented storage:
ids:   [1, 2, 3]
names: ["Alice", "Bob", "Carol"]
ages:  [30, 25, 35]
```

This supports cache-friendly sorting, SIMD-friendly filtering, efficient aggregation, and tighter memory layout.

### No Fallbacks

The Rust native module is a hard dependency, not optional.

```ts
import { window } from 'vscode';

let native: NativeBinding;
try {
  native = require('./dbeagle.node');
} catch (err) {
  const msg = `DBeagle: Failed to load native module for ${process.platform}-${process.arch}. ` +
    `This platform may not be supported. Error: ${err.message}`;
  window.showErrorMessage(msg);
  throw new Error(msg);
}

export { native };
```

Rationale:

- Silent degradation hides bugs
- Unsupported platforms should fail clearly
- The codebase stays single-path

### Native Drivers Over JDBC/ODBC

| Factor | Native Node.js Drivers | JDBC (via node-java) | ODBC |
| --- | --- | --- | --- |
| JVM required | No | Yes | No, but needs ODBC drivers |
| Install friction | `npm install` only | JDK + JAR + native bridge | Platform-specific driver setup |
| Memory footprint | ~20-50MB | ~200MB+ | ~50MB |
| Startup time | <100ms | 2-5s | <200ms |
| TypeScript types | Native | Manual bridging | Manual bridging |

Decision: native drivers.

### esbuild Over webpack

| Factor | esbuild | webpack |
| --- | --- | --- |
| Build time | ~50ms | ~5-10s |
| Config complexity | ~10 lines | ~50-100 lines |
| Tree shaking | Yes | Yes |
| Source maps | Yes | Yes |
| Watch mode | Built-in, fast | Built-in, slower |

Decision: esbuild, with separate `tsc --noEmit` type checking.

### Results UI Strategy

The goal is query-adjacent results, not literal inline rendering inside the editor buffer. In VS Code terms, the right implementation is a bottom-panel result view that follows the active SQL editor, plus a detach flow when the user wants side-by-side work.

| Approach | Pros | Cons |
| --- | --- | --- |
| Panel webview | Native panel placement, persistent, resizable, editor-adjacent | Singleton, so results are not literally embedded inside each editor |
| Editor split | Closer to per-file layout | `setEditorLayout` is global |
| Custom editor | Full control | Heavy and disruptive |

Decision: bottom-panel webview plus per-editor result state and a detachable panel. The docs should describe this as an editor-adjacent result surface, not truly inline results.

### Charting MVP Choice

Decision: use `Chart.js` in the webview for Phase 1 and Phase 2 charting.

Why this is the right MVP choice:

- It is the simplest path to bar, line, pie, and scatter charts with consistent scales, legends, and PNG export.
- Performance is good enough because the webview should receive aggregated or otherwise bounded chart data from Rust, not raw 500K-row series.
- It keeps the charting surface maintainable while the rest of the product is still being proven.

Pure canvas remains an optimization option later, but it is not the MVP direction.

### Read-Only Scope

DBeagle is intentionally read-only:

- SQL is validated before execution
- The result grid does not edit data
- The product avoids transaction handling and dirty state
- Production data is safer by default

### Secrets and Metadata

**Password storage:** use `ExtensionContext.secrets`, never settings or files.

**Schema metadata cache:**

```text
Cache Key: "${connectionId}:${catalog}:${schema}:${objectType}"
TTL: 5 minutes
Invalidation: Manual refresh
Storage: In-memory only
Warming: Fetch catalogs on connect, lazy-load everything else
```

### Configuration Settings

```jsonc
{
  "dbeagle.resultGrid.pageSize": 1000,
  "dbeagle.resultGrid.maxRows": 100000,
  "dbeagle.resultGrid.defaultView": "grid",
  "dbeagle.resultGrid.detachPosition": "beside",
  "dbeagle.query.timeout": 300,
  "dbeagle.query.executeOnSelection": true,
  "dbeagle.query.blockMutations": true,
  "dbeagle.cache.ttl": 300,
  "dbeagle.completion.enabled": true,
  "dbeagle.completion.keywords": true,
  "dbeagle.chart.defaultType": "bar",
  "dbeagle.chart.respectTheme": true,
  "dbeagle.performance.nativeThreads": 0,
  "dbeagle.connections": []
}
```

### Keybindings

| Action | Keybinding | Context | Notes |
| --- | --- | --- | --- |
| Execute query | Ctrl/Cmd+Enter | SQL editor with active connection | Primary execution shortcut |
| Execute selected | Ctrl/Cmd+Enter with selection | SQL editor | Same shortcut, selection-aware |
| Cancel query | Escape | During query execution | Standard cancel pattern |
| Toggle grid/chart | Ctrl/Cmd+Shift+G | Result view focused | Result-only shortcut |
| New SQL editor | Ctrl/Cmd+K Ctrl/Cmd+Q | DBeagle sidebar focused | Chorded to avoid conflicts |
| Refresh schema | Ctrl/Cmd+Shift+R | `dbeagle.sidebarFocused` | Scoped to sidebar focus |
| Focus connections | Ctrl/Cmd+Shift+B | Any context | Needs conflict review on final implementation |

### Dependencies

#### Runtime (TypeScript)

| Package | Purpose | Size |
| --- | --- | --- |
| `trino-client` | Trino/Presto connectivity | ~50KB |
| `chart.js` | Selected MVP charting library for the result webview | ~65KB minified |
| `@msgpack/msgpack` | MessagePack encode/decode | ~30KB |
| `pg` | PostgreSQL support | ~200KB |
| `mysql2` | MySQL support | ~300KB |

#### Runtime (Rust - native)

| Crate | Purpose |
| --- | --- |
| `napi` + `napi-derive` | Native addon framework |
| `rayon` | Parallel sort/filter |
| `rmp-serde` | MessagePack deserialization |
| `regex` | Filter predicate matching |
| `csv` | Streaming CSV export |
| `serde` + `serde_json` | JSON export |

#### Runtime (Rust - SQL parser)

| Crate | Purpose |
| --- | --- |
| `wasm-bindgen` | WASM interop |
| `sqlparser` | SQL parsing |
| `serde` + `serde_json` | AST serialization |

#### Development

| Package | Purpose |
| --- | --- |
| `@types/vscode` | VS Code API types |
| `@napi-rs/cli` | Native build tooling |
| `@vscode/test-electron` | Integration testing |
| `@vscode/vsce` | Extension packaging |
| `esbuild` | TypeScript bundling |
| `typescript` | Type checking |
| `vitest` | Unit testing |
| `wasm-pack` | WASM build tooling |
