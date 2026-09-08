# DBeagle: one runtime, three product surfaces

Research and proposal date: **2026-09-05**. Status: **proposal for discussion; implementation has not started**.

## Recommendation

Build a headless DBeagle runtime with a stable application API. Expose it through CLI and MCP adapters, keep VS Code as a host adapter, and prototype a standalone Mac application using shared browser components. Keep Rust responsible for result processing and SQL intelligence; migrate database connectivity to a Rust-hosted implementation only after a representative driver proves compatibility and useful gains.

The central decision is **who owns connections, executions, results, and policy**. They should belong to the runtime. A CLI is one way to invoke that runtime; it should not become the internal architecture that every graphical action must shell out through.

The user asked us to recommend whether to retain Node after comparing migration cost and performance; no strict no-Node constraint was imposed. The recommendation is the packaged hybrid runtime first, because the compatibility cost is concrete while a performance gain from driver replacement is unmeasured. CLI/MCP priority, preserving all five databases, and initial read-only agent access remain provisional assumptions while the other product questions are pending. A native-only Mac requirement would change the sequence below.

## Research package and evidence

Three parallel research agents examined the repository, CLI/MCP, and desktop options. A fourth investigation covered driver alternatives, data fidelity and portable persistence. Findings are consolidated here, with detailed evidence in:

- [Repository audit](./repository-audit.md): concrete source locations, coupling, current CI and extraction seams.
- [CLI and MCP](./cli-mcp-research.md): transports, client integration, execution semantics, credentials and distribution.
- [Desktop](https://github.com/prasaddpathak/dbeagle-app/blob/main/docs/research/desktop-research.md): Tauri/Electron/native comparison, shared UI, grid/editor, macOS quality and benchmark plan, now maintained with the commercial app.
- [Drivers and data](./driver-and-data-research.md): Rust/ADBC alternatives, typed results, persistence and conformance tests.

The image and existing `MCP.md`, `DESIGN.md`, and `ROADMAP.md` are historical/product context. They do not authorize implementation or override the current request. In particular, the old extension-hosted MCP plan does not satisfy users who want DBeagle with VS Code closed. Its read-only/connection-opt-in ideas remain useful proposals. This report leaves those older files intact so prior decisions are not silently rewritten.

Current source inspection and live primary documentation support this proposal. Dependency versions, host compatibility and speed claims still require implementation experiments. A framework's documentation establishes capabilities, not comparative performance.

## What the repository actually contains

| Layer | Today | Implication |
|---|---|---|
| DB drivers and pools | TypeScript: pg, mysql2, tedious, trino-client, vertica-nodejs | A fully Rust backend requires driver work, beyond extracting a CLI |
| Query lifecycle, profile persistence, policy | TypeScript, with VS Code dependencies | Extract and inject host services before exposing headless execution |
| Results | Rust through N-API; sorting, filtering, charts, exports | Reusable algorithms; remove N-API types from the core and measure synchronous work |
| SQL intelligence | Rust with WASM wrappers | Reuse parser, completion, formatting, parameters and validation |
| Results/connection UI | Browser TypeScript/DOM, with VS Code bridge | Extract shared components without requiring React or a wholesale UI rewrite |

The highest-priority correctness issue for extraction is that mutation checks currently sit in the editor execution flow. Calling the driver manager directly from a new CLI/MCP endpoint would bypass that layer. Centralize execution policy first. The [repository audit](./repository-audit.md) contains source references and a fuller coupling inventory.

## Target boundaries

```mermaid
flowchart TB
    CLI[CLI commands] --> API[Shared application API]
    AI[Claude Code / Codex / Cursor / VS Code AI] --> MCP[MCP adapter]
    MCP --> API
    VSC[VS Code host adapter] --> API
    MAC[Mac host adapter] --> API
    UI[Shared grid / charts / forms / view models] --> VSC
    UI --> MAC
    API --> EXEC[Execution and policy services]
    EXEC --> PROFILES[Profiles and credential providers]
    EXEC --> DRIVERS[Database driver adapters]
    EXEC --> SQL[Rust SQL intelligence]
    EXEC --> RESULTS[Rust result engine]
    DRIVERS --> DBS[(Databases)]
```

This diagram shows code responsibilities, not one mandatory global process. Initially each host may own its own runtime instance. Share saved profiles without sharing live transactions by accident.

**Suggested initial package layout** (names illustrative; do not mechanically move files before dependencies are understood):

```text
apps/
  cli/                    CLI entrypoint and MCP/serve command dispatch
  vscode/                 editor, tree, webview and remote-host integration
  desktop/                Mac shell, windows, menus, editor and lifecycle
packages/
  contracts/              application schemas, generated types, validation
  runtime/                headless TypeScript services and existing drivers
  mcp/                    official SDK adapter and agent result shaping
  client/                 application protocol client and supervision helpers
  ui/                     shared browser components and view models
crates/
  results/                Rust result algorithms, types and errors
  sql-parser/             existing Rust SQL intelligence
  bindings-node/          N-API boundary
  bindings-wasm/          WASM boundary when extraction is warranted
```

Do not add a future Rust service crate or individual driver crate for every possibility now. Add these when the driver experiments justify them. Keep a monorepo with the existing npm/Cargo toolchains initially; a package-manager change or build orchestrator is not necessary to establish these boundaries.

| Reusable block | Runtime responsibility | Host-specific responsibility |
|---|---|---|
| Connections | Profiles, validation, capabilities, credential references | Credential UI, supported secret-provider adapter, dialogs |
| SQL intelligence | Parse, completion data, outline, parameters, diagnostics | VS Code providers or standalone editor adapters |
| Query execution | Authorization, deadlines, session affinity, cancellation, status | Selected SQL text, progress presentation, user interaction |
| Results | Materialization, views, paging, quotas, export jobs | Grid selection, scroll position, detached windows, clipboard |
| Metadata | Database-specific discovery, scoped cache, search | VS Code tree or desktop navigation |
| UI | Grid/chart/form components, formatting, view models | Theme mapping, menus, file dialogs, window behavior |

## Process model and contracts

Support three invocation modes from the same installed product:

- **CLI commands:** one-shot execution for scripts; structured stdout, diagnostics on stderr, stable exit codes and cancellation. Interactive sessions can later pin a database connection.
- **`dbeagle mcp serve`:** long-lived, host-launched stdio adapter. It works independently of VS Code or the desktop app.
- **`dbeagle serve --stdio`:** proposed private application service for graphical hosts, with retained state and a versioned protocol. It is a different protocol mode from MCP.

Commands are proposed, not available today. Begin with a typed in-process service boundary; then put the same service behind a supervised child process. Versioned JSON-RPC control messages are a reasonable initial choice. Bound result pages; retain MessagePack inside existing native paths. Introduce negotiated binary framing only if transport measurements justify it. Keep stdout protocol-only and stderr diagnostic-only in service modes.

The application contract needs request IDs, profile IDs, live-session IDs, query IDs, result IDs, typed errors, deadlines and capabilities. It also needs an initial version/capability handshake, maximum message sizes, ordered events with generation/sequence identifiers, and rules for stale events after reconnect. A result page should include the result/view revision so a late response cannot overwrite a newer sort/filter view.

Runtime states should distinguish queued, running, cancel-requested, completed, truncated, cancelled, failed and outcome-unknown. Separate query termination from result retention: completed or cancelled work may leave an explicitly partial result available until released or expired. Never report confirmed rollback from a lost connection.

Use explicit queue, row, byte, disk and concurrency budgets. The driver must pause or stop when ingestion cannot keep up. CPU-heavy native operations should leave the UI/extension-host thread free; a separate process still needs an internal worker strategy so cancellation and control messages remain responsive during synchronous computation.

A global daemon is a later product decision. Add it only for required background queries or shared live results; then specify identity, per-client isolation, endpoint permissions, crash recovery, version upgrades and transaction ownership. Existing shared sessions in the roadmap are not a reason to make every installation run a permanent service immediately.

## CLI and MCP product

The first headless slice should cover connection listing/testing, metadata search/describe, SQL from stdin/file, typed parameters, bounded agent results, streaming export, status/cancel and diagnostics. Keep the agent tool surface small: list connections, search metadata, describe objects, execute bounded queries, inspect status/results and cancel. Add EXPLAIN with explicit engine-specific semantics; EXPLAIN ANALYZE can execute SQL.

Typed parameter binding is new contract work: current `src/query/parameters.ts` substitutes SQL text and supports `rawSql`, while the shared driver request does not carry parameter values. Introduce database-native binding where supported and explicit validated literal handling or an unsupported-feature error elsewhere. Keep raw SQL fragments separate from ordinary values; evaluate policy on the final executable statement and do not expose raw fragments as a routine agent parameter type.

Use the official TypeScript MCP SDK while the runtime is TypeScript. If a Rust runtime later owns these services, evaluate the official Rust SDK (`rmcp`). Do not add a Rust MCP wrapper solely to forward everything back to Node.

Local stdio is the first transport. Remote Streamable HTTP is a separate feature with authentication and hosting requirements. As inspected on the research date, the current MCP revision is **2026-07-28**, which changes request metadata and removes protocol-level HTTP sessions. Support the older revisions used by installed hosts through a tested SDK compatibility path. Do not tie DBeagle transaction/result ownership to MCP transport sessions. [MCP transport specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports)

The [CLI/MCP report](./cli-mcp-research.md) includes official setup references for all four requested clients. Before release, actually test minimum supported client versions for launch, discovery, query, cancellation, timeout, restart, result expiry and older-protocol fallback. Documentation review is not an interoperability certification.

Agent access defaults to explicitly exposed connections and read-only policy, independent of the human UI toggle. Enforce policy inside the shared service; supplement parser checks with database roles and supported transaction restrictions. Schema comments, result cells and errors remain untrusted data. A client-supplied `approved` or `human` flag cannot grant write access.

## Rust and driver strategy

There are three viable routes:

| Route | Best fit | Tradeoff |
|---|---|---|
| Extract Node/Rust runtime first | Fast delivery, preserve five engines | Runtime packaging remains; fewer immediate language changes |
| Rust service with selected adapters | Strict no-Node goal, narrower initial scope | Reimplement orchestration and certify driver behavior |
| Rust host using ADBC/vendor adapters | Broad connectivity with less wire-protocol ownership | Native library distribution, per-driver capabilities and platform coverage |

Migration cost is lowest for headless extraction because networking, metadata and driver quirks already exist. A Rust-hosted route must additionally port orchestration and validate auth, type conversion, transactions and cancellation for each engine; ADBC can reduce implementation work but not eliminate validation. The performance opportunity is different: Rust-hosted drivers may remove Node object creation and a serialization boundary, while retaining Node lets us first address observed synchronous native calls, repeated view construction and grid rebuilding. None of those potential gains has been benchmarked here. Therefore the driver experiment should report both engineering effort and end-to-end improvement; a narrow microbenchmark is insufficient to reverse the initial recommendation.

ADBC now lists PostgreSQL, MySQL, SQL Server and Trino, with a Rust driver manager available. It warrants a serious prototype. The inspected registry's Mac binaries list arm64; DBeagle's current Intel support needs an explicit solution. Vertica and specialized auth/TLS/cancellation remain compatibility work. SQLx alone does not cover the shipped five-engine set. [ADBC driver inventory](https://arrow.apache.org/adbc/current/driver/index.html), [SQLx](https://github.com/launchbadge/sqlx)

The recommended first Rust experiment compares PostgreSQL through a candidate adapter with the existing driver, followed by SQL Server or Trino to challenge the abstraction. Preserve one conformance suite and one policy implementation. Avoid indefinitely maintaining equivalent production drivers in two languages: switch a driver after parity gates, or keep the existing implementation if the experiment does not justify replacement.

Follow-up on vendor drivers: only the current Trino connection is HTTP-based; the other four use database socket protocols. ODBC is a viable Rust integration route and should be a first-class adapter option alongside ADBC and protocol-native drivers. Prioritize a SQL Server comparison of tedious, Microsoft's ODBC driver through Rust, and ADBC; add a Vertica vendor ODBC compatibility slice. PostgreSQL remains the simpler extraction smoke path. See the [vendor-driver follow-up](./driver-and-data-research.md#follow-up-current-protocols-and-vendor-drivers) for the interface/transport distinction, official driver sources and packaging considerations.

If **no Node in the first standalone release** is mandatory, move this driver validation ahead of CLI launch, choose the first supported databases explicitly, and accept that this is a larger engine project. Do not silently drop current database support.

## Mac application and performance

Prototype **Tauri 2** first for shared browser UI plus Rust integration. Compare it with Electron using the same backend and workload. A temporary Node sidecar is feasible but counts in package size, total memory, updates and signing. Choose SwiftUI/AppKit if native Mac behavior is the higher priority or the representative web prototype fails; that path reuses the engine and contracts while requiring a second UI stack. [Tauri process model](https://v2.tauri.app/concept/process-model/), [Tauri sidecars](https://v2.tauri.app/develop/sidecar/), [Apple AppKit integration](https://developer.apple.com/documentation/swiftui/appkit-integration)

Keep the VS Code editor and native tree integration in the extension. For desktop, prototype one SQL editor (Monaco is the first candidate) and adapt the existing SQL intelligence; sharing a parser does not mean Monaco can run VS Code providers directly. Retain the current browser components initially, then improve grid updates and virtualization based on measured costs. Do not bundle a frontend framework migration into runtime extraction.

To compete with DataGrip, define daily workflow wins: fast connection/table discovery, correct SQL completion, responsive results during execution, dependable cancel, useful plans, exact copy/export and work restoration. Advanced table editing, transactions, schema comparison, SSH/SSO and administration need explicit priority; they are not supplied by a desktop shell. DataGrip already documents substantial data-editor and query-plan functionality. [DataGrip data editor](https://www.jetbrains.com/help/datagrip/data-editor-and-viewer.html), [query plans](https://www.jetbrains.com/help/datagrip/query-execution-plan.html)

Measure release builds on agreed hardware and server fixtures: startup to editable SQL, first visible row, result throughput, total process-tree memory, p95 input/page latency, sort/filter/export, concurrency and cancellation. Include 100k narrow rows, wide tables, huge cells, exact decimals/bigints, Unicode, large schemas, network failure and keyboard/VoiceOver use. Larger-than-memory scenarios require spill or explicit refusal, not an unbounded allocation. Record server execution time separately from client overhead. Compare the same query limits and caching state in DataGrip before making a superiority claim.

Suggested targets such as sub-100 ms UI acknowledgment and bounded memory are proposals to validate, not achieved measurements. The [desktop report](https://github.com/prasaddpathak/dbeagle-app/blob/main/docs/research/desktop-research.md) supplies the benchmark matrix and macOS signing/notarization/updater requirements.

## Migration sequence with release gates

| Stage | Concrete work | Exit gate |
|---|---|---|
| 0. Baseline and decisions | Capture current user flows, driver capabilities, representative performance and required platforms | Agreed first audience, Node constraint, database/auth matrix, write policy and measurable workflow targets |
| 1. Extract boundaries | Plain Rust result types/errors; headless config/profile/secret interfaces; central policy; shared UI host bridge | Existing extension behavior and CI remain intact; core packages cannot import VS Code/Tauri |
| 2. Deliver headless | CLI + MCP over the existing runtime; portable profiles; bounded query/status/cancel/export | Works with editors closed; all promised drivers pass integration; requested agent clients pass interoperability checks |
| 3. Isolate VS Code runtime | Supervised child service, application version handshake, remote-host packaging, session cleanup | Old/new execution paths meet correctness and responsiveness gates; no mandatory Mac app dependency |
| 4. Challenge engine and shell choices | PostgreSQL plus difficult-driver Rust/ADBC experiments; shared-UI Tauri/Electron comparison | Measured compatibility/performance and packaging decision; successful credential access from shipped binaries |
| 5. Desktop alpha | Connect → find table → query → inspect/cancel → export → restore; native menus and accessibility | Signed/notarized install, keyboard/VoiceOver tasks, update recovery, bounded resources |
| 6. Consolidate and expand | Retire replaced adapters; add justified drivers, writes or shared-session broker | One owner per service, migration/rollback compatibility, no permanent parallel implementation drift |

Stage 4 experiments can run alongside headless delivery after contracts stabilize. Calendar estimates would be misleading until team capacity, auth coverage and driver scope are known. Keep stages independently shippable and migrate one complete workflow before moving the whole tree.

For rollout, first point the existing extension at the extracted in-process runtime, then introduce its child-service adapter. Keep an explicit temporary old/new selection for testing; never run both paths against a live mutating query. Preserve connection IDs and back up nonsecret profile metadata before migration. Do not delete old secrets until destination access has been verified. Schema migrations must support the promised downgrade window or state clearly when restoring a backup is required.

## Verification completed and still needed

Executed during this research:

- `npm run typecheck`: passed.
- `npm run test:unit`: **48 files, 236 tests passed**.

These are current checkout checks, not tests of the proposed architecture. The repository audit inspected CI definitions; this turn did not run live-database integration, Rust tests, packaged clients, desktop prototypes or performance benchmarks. Only research documents were added.

## Product decisions still open

The Node-free question is answered: make an evidence-based recommendation, as given above. The other questions already sent cover first audience, native-versus-shared Mac UI, team/timeline, databases, business model and agent writes. Additional decisions for architecture sign-off:

1. Share saved connections only, or also live queries/transactions between agent and GUI?
2. Keep all current platform targets, including Intel Mac and remote Linux VS Code hosts?
3. Which three DataGrip workflows, dataset sizes and minimum hardware define success?
4. Which advanced auth flows, SSH tunnels, write/edit/transaction features are needed at launch?

Default if preferences remain unanswered: prioritize independent CLI/MCP, preserve five drivers and existing platforms, use the hybrid runtime initially, keep agent operations read-only, share profiles but isolate live sessions, and gate the Tauri decision on a prototype. This is a reversible proposal, not inferred approval to ship those product choices.
