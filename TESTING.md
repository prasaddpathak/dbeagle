# DBeagle Testing

## Quality Strategy

The plan assumes three layers of validation:

1. Rust unit tests for the core data engine and parser behavior
2. TypeScript unit tests for orchestration and VS Code-facing logic
3. Integration tests for the end-to-end extension workflow

CI currently enforces type safety and correctness. Performance benchmarks are kept as a manual local check until the benchmark runtime is short enough for routine CI use.

## Rust Unit Tests (`cargo test`)

- ResultStore correctness: ingest, sort, filter, paginate, aggregate
- Streaming builder correctness: append, finalize, and partial page availability
- Sort stability and edge cases such as null handling, empty sets, and single-row inputs
- Filter predicate matching for regex, ranges, and nulls
- CSV and JSON export correctness
- SQL parser behavior for validation, completion context, and formatting
- Benchmark coverage for sort/filter at 10K, 100K, and 1M rows

## TypeScript Unit Tests (Vitest)

- Driver interface compliance with mocked Trino HTTP behavior
- Native binding wrapper behavior with the Rust addon mocked
- Cache manager TTL and invalidation behavior
- Connection config validation

## Integration Tests (`@vscode/test-electron`)

- Tree view rendering and navigation
- Command registration and command execution
- Full query pipeline: execute -> Rust streaming ingest -> first page render -> finalize -> full result interactions
- Webview panel lifecycle
- Streaming result lifecycle, including partial-state UI and final-state UI
- IntelliSense provider responses
- Settings integration

## Local Database Environments (`test/local/`)

Use `test/local/` for reproducible local database targets that support manual extension testing. This keeps the existing unit test suite in `test/` intact while leaving room for future databases such as `test/local/postgres/` or `test/local/mysql/`.

Current setup:

- `test/local/trino/`: pinned Docker image and compose file for a writable local Trino instance
- `test/local/seed_trino_dummy_data.py`: creates a demo schema/table and materializes a wide synthetic dataset through Trino's HTTP API

Helpful commands:

- `npm run test:local:trino:up`
- `npm run test:local:trino:seed`
- `npm run test:local:trino:down`

## Performance Benchmarks (`test/bench/`)

Benchmarks should run via `cargo bench` and a Vitest harness that calls the native module. For now, they are intended for manual local runs such as `npm run bench:rust`.

| Benchmark | Target | Fail Threshold |
| --- | --- | --- |
| Sort 100K rows (1 col) | <100ms | 200ms |
| Sort 100K rows (3 cols) | <200ms | 400ms |
| Sort 500K rows (1 col) | <500ms | 1s |
| Filter 100K rows (regex) | <50ms | 100ms |
| Filter 500K rows (regex) | <250ms | 500ms |
| Export 100K rows CSV | <200ms | 400ms |
| Export 500K rows CSV | <1s | 2s |
| SQL parse (complex query) | <10ms | 50ms |
| Ingest 100K rows (streamed MessagePack -> columnar) | <100ms | 200ms |

If any benchmark exceeds the fail threshold during a local benchmark run, it should be treated as a release blocker and investigated before merging or shipping.

## Manual Testing Matrix

- [ ] Fresh install activation time stays under 100ms
- [ ] Connect to Trino, browse schema, and run a query end to end
- [ ] First result page appears before the full query finishes on long-running streams
- [ ] Sort and filter a 100K+ row result set with no UI freeze
- [ ] Complete a 500K-row sort in under 200ms after ingestion
- [ ] Cancel a long-running query
- [ ] Reconnect after a network interruption
- [ ] Use multiple simultaneous connections
- [ ] Verify missing-native-module failures are clear and block activation
- [ ] Verify charting uses the selected MVP library and behaves correctly after result finalization

## Performance Budgets

| Metric | Target | Powered By |
| --- | --- | --- |
| Extension activation | <100ms | Lazy activation, esbuild |
| Tree view first paint | <200ms after connect | Lazy tree, cached metadata |
| Result first paint after enough rows for page 1 | <200ms | Streaming ingest + immediate `get_page(0, pageSize)` |
| Result ready for full interactions after last row received | <500ms | Rust finalize + stable first page |
| Sort 100K rows | <100ms | Rust Rayon parallel sort |
| Filter 100K rows | <50ms | Rust regex/predicate engine |
| CSV export 100K rows | <200ms | Rust streaming file I/O |
| SQL parse (autocomplete) | <10ms | `sqlparser-rs` WASM |
| Result grid scroll | 60fps, no dropped frames | Page-based rendering |
| Extension bundle size | <8MB per platform | Native binary + WASM + JS |
| Memory (idle, 1 connection) | <50MB | Lean extension host behavior |
| Memory (1 connection, 100K rows) | <150MB steady-state | Rust columnar storage, without full-result JS buffering |

## CI and Release Gates

- Run lint, typecheck, Rust tests, and Vitest in CI
- Build release artifacts for supported platforms
- Include the SQL parser WASM artifact in every package
- Run benchmark threshold checks manually before larger merges or release candidates
- Keep release builds optimized for runtime performance, not just binary size
