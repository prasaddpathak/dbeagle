# DBeagle

DBeagle is a read-only VS Code extension for Trino with a TypeScript extension host, a Rust native result engine, and a Rust/WASM SQL parser.

## What V1 Includes

- Trino connection management with passwords in VS Code secrets
- read-only query execution from SQL editors
- streamed result sessions with paging, filtering, search, charting, and export
- enforced `dbeagle.resultGrid.maxRows` truncation instead of silent over-ingest
- exact platform binary and parser bundle loading with no compatibility fallbacks

## Development

```bash
npm ci
npm run lint
npm run typecheck
cargo test --workspace
npm run test:coverage
npm run build
npm run bench:rust
```

## Packaging

- `npm run package:vsix -- --target <target> --output <path>`
- CI validates every change.
- The release workflow packages platform-specific VSIX artifacts from tagged builds.

See [DESIGN.md](./DESIGN.md) for architecture and [TESTING.md](./TESTING.md) for validation policy.
