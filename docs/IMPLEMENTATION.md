# DBeagle core implementation status

Updated 2026-09-07. This MIT-licensed repository implements the free VS Code extension, standalone CLI, MCP server, database drivers, and shared Node/Rust runtime. The commercial desktop product is maintained independently in [prasaddpathak/dbeagle-app](https://github.com/prasaddpathak/dbeagle-app).

## Implemented boundaries

| Block | Responsibility | Consumers |
|---|---|---|
| `crates/results` | Host-independent Rust result storage, views, charts, CSV/JSON export | N-API adapter and future Rust hosts |
| `crates/sql-parser` | SQL classification, formatting, completion, and editor intelligence | Shared runtime and VS Code |
| `src/runtime` | Drivers, profiles, secrets, query lifecycle, quotas, policy, native bindings | CLI, MCP, VS Code, compatible clients |
| `src/cli.ts` | Human commands, streaming NDJSON, diagnostics, and MCP configuration | Bundled standalone launcher |
| `src/cli/mcp.ts` | Official SDK stdio adapter with bounded read-only tools | MCP clients |
| `src/runtime/vscodeDriver.ts` | Supervised child adapter for extension workflows | VS Code extension host |
| `webview` | Connection, parameter, and result presentation | VS Code webviews |

The Rust result crate has no Node, VS Code, Tauri, or desktop dependency. Database drivers remain in Node. Standalone packages include Node, the JavaScript bundle, native addon, WASM parser, license notices, build manifest, and checksums. The VS Code extension uses its own host process; installing the commercial desktop app is unnecessary.

Saved profiles use atomic writes under a file lock. Credentials use explicit environment references or macOS Keychain; VS Code can supply existing credentials through an ephemeral session. Live connections and results belong to one runtime process.

The default page is 100 rows and is adjustable through each client. Agent queries default to 100 rows, cap at 1,000, require per-profile opt-in, and accept one read-only statement. SQL classification supplements database permissions; it does not replace a database read-only role.

Cancellation remains pending until the driver settles. Results report truncation and cancellation explicitly. Child crashes reject pending requests without replaying SQL. Result retention is bounded and expires after inactivity. Raw numeric values survive transport and export; exact bigint/decimal comparisons and explicit NULL ordering are covered by Rust tests.

## Desktop integration

`npm run package:cli` is the supported handoff to the separate desktop repository. `BUILD.json` identifies the runtime version, target, protocol, drivers, limits, parser, and native availability. Desktop packaging must validate the target and protocol before embedding an artifact. See [DESKTOP_INTEGRATION.md](./DESKTOP_INTEGRATION.md).

This repository contains no Tauri shell, desktop UI, desktop packaging script, or desktop release job. Runtime and VS Code releases remain independent of the paid product.

## Validation evidence

- TypeScript, lint, unit coverage, Rust workspace, and release builds are enforced by CI.
- Rust result-store and parser coverage includes exact numeric ordering, cache invalidation, and export fidelity.
- Integration coverage exercises all five database drivers, the shared runtime, official MCP client, CLI streaming, and cancellation.
- VS Code extension-host smoke coverage validates activation and core commands.
- Runtime archives are emitted for Linux x64, macOS Intel, macOS Apple Silicon, and Windows x64 with SHA-256 sidecars.

## Build and review

```sh
npm ci
npm run build:release
npm run typecheck
npm run lint
npm run test:unit
cargo test --workspace
npm run test:integration:drivers  # requires local database fixtures
npm run package:cli
npm run package:vsix -- --target darwin-arm64
```

The release workflow builds the four existing VSIX targets and matching standalone CLI archives. It does not build or publish the commercial desktop application.

## Remaining release gates

Clean-machine archive installation and current Claude Code, Codex, Cursor, and VS Code MCP interoperability remain product-level gates. Windows and Linux secret storage currently require environment-backed references; native vault support is future work. Driver rewrites and ODBC/ADBC/JDBC experiments remain deferred. Typed CLI parameter binding, advanced administration, shared live-session brokers, and agent writes are not implemented.

See [CLI usage](./CLI.md) and the [architecture proposal](./research/architecture-proposal.md). Research documents describe the options evaluated at the time; this file records the current repository boundary.
