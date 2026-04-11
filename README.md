<p align="center">
  <img src="resources/logo/Logo%20svg.svg" alt="DBeagle logo" width="220" />
</p>

<h1 align="center">DBeagle</h1>

<p align="center"><strong>Fast, read-only SQL exploration in VS Code.</strong></p>

<p align="center">Built for developers and data engineers who need safer production access and responsive large-result exploration without leaving the editor.</p>

DBeagle is a focused SQL explorer for people who already live in VS Code. It is designed for quick inspection of production or warehouse data, not database administration. The goal is simple: connect fast, query safely, explore large results smoothly, and stay close to your code.

## Why DBeagle

Most database tools force an awkward tradeoff:

- lightweight editor extensions often feel slow or flimsy once result sets grow
- heavyweight desktop clients are overkill for quick exploration
- write-capable tools add risk and UI complexity when all you need is safe inspection
- switching away from VS Code breaks the flow between code, queries, and investigation

DBeagle is built around that gap.

- Read-only by design: the intended workflow is exploration, and mutating SQL is blocked by default.
- Focused interface: fewer admin surfaces, less clutter, and a clearer mental model.
- Built for large results: streamed ingestion and a native result engine keep the grid responsive.
- VS Code-native: query from the editor, inspect results nearby, and keep the workflow in one place.

## Who It's For

DBeagle is built first for:

- data engineers
- analytics engineers
- backend developers

More specifically, it is for people who already work in VS Code and regularly need to inspect real data without reaching for a heavyweight database client.

## What DBeagle Does Today

The current product scope is intentionally narrow and focused:

- driver-shaped connection management with secure credential storage
- five shipped runtime drivers today: Trino, PostgreSQL, MySQL, SQL Server, and Vertica
- SQL execution from the active editor or selection
- read-only query validation before execution
- streamed result ingestion with paging, search, filtering, sorting, and export
- table previews from the connection tree
- result views that stay attached to the editor or detach into their own panel
- charting for finalized result sets
- query cancellation, execution timing, and diagnostics
- fail-loudly runtime behavior with no compatibility shims, silent retries, or manual/static runtime data

## What DBeagle Is Not

DBeagle is deliberately not trying to be:

- a database admin tool
- a general-purpose write client
- a BI dashboard
- a full DBA IDE

That constraint is part of the product, not a missing feature. The goal is a safer, faster, more focused query surface for day-to-day exploration.

## Why It Stays Responsive

The architecture exists to support the product promise, not the other way around.

- TypeScript handles the VS Code extension host, connection flows, and editor integration.
- Rust handles performance-critical result operations such as ingest, paging, filtering, sorting, chart shaping, and export.
- A Rust-based SQL parser compiled to WebAssembly handles splitting, read-only checks, completion context, and formatting support.

This hybrid design keeps the extension lightweight while moving hot-path data work out of the UI-sensitive JavaScript layer.

If you want the implementation details, see [DESIGN.md](./DESIGN.md).

## Current Scope

V1 is intentionally constrained:

- five shipped driver implementations: Trino, PostgreSQL, MySQL, SQL Server, and Vertica
- shared driver descriptors and persisted connection models are already generalized for future engines
- parser dialects focused on `trino`, `postgres`, `mysql`, `mssql`, `vertica`, and `ansi`
- read-only exploration over administration
- one primary result surface: grid first, charts after finalization
- no backward-compatibility readers, compatibility aliases, or fail-soft runtime fallbacks

That narrow scope is what makes the positioning and product behavior coherent.

## Development

```bash
npm ci
npm run test:baseline
npm run bench:rust
```

`npm run test:baseline` runs the current validation gate: lint, typecheck, Rust workspace tests, Vitest coverage, and the extension build.

CI additionally runs `npm run bench:rust` so the native and parser benchmark budgets stay enforced on pull requests and release validation.

For reproducible local database checks:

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

See [TESTING.md](./TESTING.md) and [test/local/README.md](./test/local/README.md) for the validation policy, driver smoke matrix, and local target details.

## Packaging

- `npm run package:vsix -- --target <target> --output <path>`
- CI validates every change.
- Tagged releases currently package `darwin-x64`, `linux-x64`, and `win32-x64` VSIX artifacts.
- Local source builds still load the exact host-native binary when that binary has been built into `native/`.

## Roadmap

The roadmap is intentionally focused on deepening the core workflow before broadening the surface area.

See [ROADMAP.md](./ROADMAP.md) for the planned sequence.
