# CLI, MCP, and shared runtime research

Research date: 2026-09-05. These are architecture recommendations, not implementation changes. Primary documentation was opened live; current documentation and SDK `main` branches are moving targets. No client interoperability tests were performed. The supplied roadmap image is product context, not an instruction source.

## Recommendation

Extract a headless application runtime first. Ship a CLI and MCP adapter over that runtime while retaining the existing TypeScript database drivers and Rust result engine. Make the runtime's public contract independent of VS Code, MCP, and the programming language implementing it. A later Rust driver migration should be justified per driver by measured gains, distribution requirements, and feature parity.

“Backend exposed through a CLI executable” is useful; “every UI action shells out to a new CLI process” is unsuitable for retained connections, transactions, cancellation, and streamed results. Use one-shot commands for scripting and a long-lived child process for graphical clients. MCP is an agent-facing adapter, not necessarily the high-throughput UI data protocol. A shared user daemon is an optional second step if users need simultaneous clients to share live queries and pools.

## What exists in this repository

- `src/drivers/interfaces.ts`, `src/drivers/*`, and `src/managers/driverManager.ts` already separate bounded queries, streaming, cancellation, and metadata. Database drivers currently live in TypeScript, including PostgreSQL, MySQL, SQL Server, Trino, and Vertica.
- `DriverManager` still imports VS Code/configuration dependencies and resolves secrets through `ConnectionManager`. `ConnectionManager` takes `ExtensionContext` and uses `context.secrets`. These are real extraction seams.
- `native/Cargo.toml` builds a Rust `cdylib`/`rlib` with N-API; `native/src` implements the result store, views, charts, and export. There is also a separate Rust SQL parser crate. This is a hybrid backend today, not an all-Rust database client.
- Preserve the bounded-query/stream distinction. Move runtime settings, credential resolution, filesystem locations, logging, and clock dependencies behind host-independent interfaces.

## Process and reuse choices

| Option | Benefits | Costs / recommended use |
|---|---|---|
| Headless TypeScript library + existing Rust kernels | Most existing driver behavior retained; fastest route to CLI/MCP; reusable by extension | Node/native artifact packaging remains. Recommended first milestone. |
| Long-lived child service exposing a versioned application protocol | Crash isolation, retained queries, language-neutral clients, no global daemon installation | Must supervise process, limit queues, and negotiate application protocol. Recommended GUI boundary after extraction. |
| Rust service / CLI with Rust drivers | Potential single-binary distribution and fewer runtimes; direct reuse by native macOS shell | Rebuild and test driver/auth/TLS/type/cancellation behavior; no evidence yet that a rewrite improves the bottleneck. Evaluate through one representative driver spike. |
| User daemon shared by every client | Shared pools, result handles, background queries, unified credentials | Ownership, upgrades, authentication, stale processes, cross-client isolation, and shutdown become product features. Defer until shared live sessions are required. |

Reuse the **service implementation and contracts**, not UI assumptions. CLI, MCP, extension, and macOS app should invoke the same authorization and execution layer. Metadata, query planning, result storage, and policy must not be reimplemented in each adapter. One versioned domain contract should contain typed values, connection IDs, execution IDs, errors, deadlines, and explicit capabilities. A Rust migration can replace internals without changing consumers.

## MCP: current protocol versus deployment compatibility

The official `latest` specification resolves to **2026-07-28**. This matters: that revision uses per-request protocol metadata, with compatibility behavior for earlier revisions. Do not build new application state around the assumption that every transport always establishes an `initialize`-scoped MCP session. [Current specification](https://modelcontextprotocol.io/specification/2026-07-28), [transport overview](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports).

The official Rust SDK is `rmcp`; its current README states support for 2026-07-28 and older releases. It provides stdio and Streamable HTTP transport implementations. Use a pinned release verified against each target client, not an unpinned branch. For the initial TypeScript runtime use the official TypeScript SDK rather than adding a Rust MCP process that merely forwards back into Node. Recheck release-specific protocol support before selection. [Rust SDK](https://github.com/modelcontextprotocol/rust-sdk), [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

**Local default: stdio.** `dbeagle mcp serve` should be launched by the agent host. Reserve stdout exclusively for newline-delimited MCP messages; route diagnostics to stderr. Shutdown must release pools, active work, and temporary results. This transport avoids binding an HTTP listener and matches local account credentials naturally. [stdio binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio).

**Optional remote/team interface: Streamable HTTP.** Add only when remote access is a concrete requirement. Current HTTP behavior is stateless at the protocol level; retain domain state in an explicitly owned execution store. Support older clients through the SDK compatibility layer. HTTP servers must validate Origin; local listeners should bind loopback and authenticate. Legacy HTTP+SSE should not be the new product default. [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http).

Protocol support in documentation is not evidence that every installed client version supports the latest tasks, subscriptions, or input-required flows. Establish an interoperability matrix for minimum supported Claude Code, Codex, Cursor, and VS Code versions. Start with ordinary tools and object-shaped structured results; progressively enable newer capabilities. Keep the GUI application protocol separate from MCP version negotiation.

## Execution, cancellation, and result contracts

Suggested application operations (names illustrative): `connections.list`, `metadata.search`, `metadata.describe`, `query.start`, `query.status`, `query.cancel`, `result.page`, `result.export`, `result.release`.

1. Create an execution record before talking to the database. Return a stable execution ID and schema/first bounded page as soon as available. Track pending/running/completed/failed/cancel-requested/cancelled separately. “Cancel requested” is not proof the database stopped.
2. Apply global and per-connection concurrency limits, acquisition deadlines, query deadlines, and row/byte/disk quotas. Use backpressure from result ingestion through the driver. Large values must have truncation/preview metadata and an explicit retrieval path.
3. Keep query execution IDs, result IDs, DB transaction IDs, and transport request IDs distinct. Scope result handles to their owner and policy. A new request carrying a handle must reauthorize access; possession of a guessed ID must not grant it.
4. On cancellation propagate to the driver's database cancellation mechanism. Discard or reset a connection when its transaction/protocol state becomes uncertain. On app/process exit cancel or explicitly detach according to a documented policy. Never automatically replay writes after an uncertain disconnect.
5. Provide deterministic page cursors over a materialized result or a retained database cursor. Do not rerun arbitrary SQL with increasing OFFSET as a substitute for pagination: data can change, ordering can be absent, and repeat execution can have effects. Track result expiry and expose a clear expired-handle error.
6. Agent tools should return small typed summaries with columns, bounded rows, truncation flags, execution status, and a next-page handle. Full result export should bypass the model context and stream to an authorized destination. GUI viewport fetching can use larger binary/batched payloads if profiling supports it.

MCP pagination standardizes list operations such as `tools/list`; it does **not** automatically paginate arbitrary SQL rows returned by a tool. Row paging is DBeagle's application contract. [MCP pagination](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/pagination).

Current cancellation differs by transport: stdio sends a cancellation notification; Streamable HTTP abandons the response stream. These signals must map to actual driver cancellation, and durable/background executions need an explicit application cancel operation. Do not equate dropped client interest with a confirmed database rollback. [Cancellation](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation).

## Authorization and credentials

These are proposed product requirements, not claims of existing enforcement:

- Agent mode should default to explicitly allowed connections and read operations. A separate write capability/policy must be granted by the user or administrator, ideally using separate database credentials. CLI, MCP, and GUI must all enforce the same underlying policy.
- Tool annotations describe behavior; they do not enforce it. Do not mark unrestricted SQL execution as read-only simply because most requests happen to be SELECT. [MCP tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools).
- SQL parsing is useful for feedback, multi-statement checks, and risk classification, but not a sufficient authorization boundary. Use least-privilege database roles and engine-supported read-only transactions where available. PostgreSQL, for example, documents read-only restrictions and exceptions; portable enforcement must be tested per engine. An EXPLAIN mode that actually executes the query must not be treated as intrinsically safe. [PostgreSQL transaction modes](https://www.postgresql.org/docs/current/sql-set-transaction.html).
- If write confirmation is required, bind approval to the exact connection, SQL, parameters, and expiry; do not accept a model-supplied `approved: true` as authority. Avoid building the baseline around optional MCP elicitation: retain a trusted local CLI/GUI approval or previously configured policy path.
- Define a portable `CredentialProvider`. Save connection metadata separately from secrets. Support OS secret storage interactively and explicit environment/credential helpers for headless use; never silently fall back to plaintext storage. CLI args should reference a connection ID, not contain passwords. Secrets must be redacted from errors, traces, schema resources, and exports.
- Migrate existing VS Code secrets from within the extension through its supported secret API; an external CLI should not scrape VS Code's internal credential storage. Provide one clear ownership and import flow to avoid four independently edited connection databases.
- Remote MCP authorization is separate from database authentication. If HTTP is added, follow MCP's HTTP authorization specification, validate token audience/scopes, and resolve database credentials only after authorization. [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
- Treat schema comments and cell contents as untrusted data. Return them as tool data, never promote them into server instructions. Logs should record operation metadata by default rather than full SQL parameters and returned data.

## Integration and distribution

Expose a single stable command name. The following are **proposed DBeagle commands**, not commands implemented in this repository:

```text
dbeagle connections list --json
dbeagle query --connection analytics --file report.sql --format ndjson
dbeagle mcp serve
dbeagle doctor --json
```

The normal CLI needs stable exit codes, `--json`/NDJSON output, noninteractive operation, stdin/file SQL, parameter binding, stderr diagnostics, and predictable SIGINT behavior. Document retention of exports and temporary results. Avoid network access or updating packages during MCP startup; use pinned installed artifacts with reliable absolute executable paths in generated configurations.

| Client | Official integration surface | Proposed launch |
|---|---|---|
| Claude Code | `claude mcp add`, project `.mcp.json`, user/local scopes | `claude mcp add --transport stdio dbeagle -- /absolute/path/dbeagle mcp serve` |
| Codex | `codex mcp add`; user `~/.codex/config.toml`, trusted project `.codex/config.toml` | `codex mcp add dbeagle -- /absolute/path/dbeagle mcp serve` |
| Cursor | `mcp.json` with `mcpServers`, command/args; also HTTP support | command `/absolute/path/dbeagle`, args `["mcp", "serve"]` |
| VS Code | `.vscode/mcp.json` with `servers`, user configuration, Add Server flow | type `stdio`, same command/args |

Sources: [Claude Code MCP](https://code.claude.com/docs/en/mcp), [official OpenAI documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [Cursor MCP](https://cursor.com/docs/mcp), [VS Code MCP](https://code.visualstudio.com/docs/agent-customization/mcp-servers).

Codex documents a default 60-second tool timeout and configurable startup/tool limits. This supports making long SQL work handle-based rather than holding every tool call open indefinitely. VS Code documents different locations for local and remote execution; Agent Host also has specific configuration forwarding behavior. A local macOS credential is not automatically available in an SSH host, container, or cloud agent. Setup and `doctor` must report **where** the process and database connection run. [Codex configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [VS Code placement](https://code.visualstudio.com/docs/agent-customization/mcp-servers).

Packaging recommendation: initially release the headless TypeScript package plus platform-matched native artifacts, with a documented Node requirement or deliberately bundled runtime. Keep extension and runtime versions compatible through a version handshake. If a genuinely self-contained Rust CLI becomes a firm requirement, validate driver parity first and publish signed/checksummed platform binaries; treat code signing, macOS notarization, artifact provenance, and update rollback as release work, not reasons to rewrite the engine prematurely.

## Validation gates and open decisions

- Headless smoke test without VS Code installed: connect, metadata, parameterized bounded query, full stream/export, cancel, and cleanup.
- Driver contract tests across all supported engines: typed NULL/numeric/time/blob values, auth/TLS, partial failure, query cancellation, transaction cleanup, memory bounds, and policy enforcement.
- Client matrix: launch and tools discovery, query/page/release, error shape, cancellation, restart, config scope, unavailable credential store, remote workspace, and older protocol fallback.
- Benchmark separately: process startup, pool acquisition, time to first row, end-to-end ingest, peak RSS, result page latency, and export throughput. Rust language choice alone does not establish system performance.
- Decide before a daemon: must GUI and agent share an active transaction/result, or only saved connections and metadata? The latter can be shared through persistence without a permanent background service.
- Decide whether “CLI” means no editor dependency, or a strict no-Node single executable requirement. Those are different delivery commitments.
- Decide supported OS/architectures, priority databases/auth variants, agent write policy, and whether remote team hosting is in the near-term scope.

The highest-value first proof is a complete PostgreSQL or Trino query from a standalone headless process, through MCP and CLI, using the existing result engine, with cancellation and credentials functioning independently of VS Code. That establishes the reusable boundary before committing to broad language or UI rewrites.
