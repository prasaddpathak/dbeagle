# DBeagle MCP Integration Plan

> **Status**: Implementation Planned
> **Last Updated**: 2026-04-11
> **Decisions**: Thin adapter over the existing DBeagle runtime | Hard read-only only | All shipped drivers in scope | Bounded responses over live DB cursors | Explicit per-connection opt-in

## Overview

This document describes how DBeagle should expose a Model Context Protocol (MCP) tool surface to AI assistants without introducing a second database runtime.

The key idea is simple:

- MCP should reuse DBeagle's existing connection, driver, parser, and metadata systems.
- MCP should remain read-only even if the human UI is temporarily write-enabled.
- MCP should support all currently shipped drivers through the shared driver abstraction.
- MCP responses should be small, deterministic, and safe for repeated LLM tool calls.

## Goals

- Reuse the current TypeScript driver/runtime layer and existing Rust components.
- Keep MCP narrowly scoped to read-only exploration.
- Support Trino, PostgreSQL, MySQL, SQL Server, and Vertica from the first MCP release.
- Make future driver adoption cheap by depending on the shared driver contract instead of MCP-specific implementations.
- Fail loudly with clear errors instead of falling back to synthetic data or partial compatibility behavior.

## Non-Goals

- Building a second Rust database client stack beside the current runtime.
- Adding transaction control, mutation support, or database administration features.
- Introducing live database cursor pagination as the default MCP response model in V1.
- Passing all resolved credentials to a child process in bulk through environment variables.

## Current System Snapshot

DBeagle already has most of the runtime pieces MCP needs.

| Component | Current role | MCP reuse |
|----------|--------------|-----------|
| `ConnectionManager` | Stores typed connection definitions in VS Code settings and passwords in `SecretStorage` | Source of saved connections, defaults, and on-demand secret resolution |
| `DriverManager` + `DatabaseDriver` | Shared runtime abstraction for connect, execute, stream, preview, and metadata across all shipped drivers | Primary MCP execution and metadata boundary |
| SQL parser (Rust -> WASM) | Statement splitting, parsing, read-only validation, completion context, formatting | Enforce one-statement and read-only MCP rules |
| Schema scope (`activeSchemas`) | Filters metadata tree and completion snapshots by connection-selected schemas | Must be honored by MCP metadata tools |
| `QueryHistoryStore` | Stores query execution metadata in workspace state | Can inform later history/audit features |
| Native result engine (Rust via napi-rs) | Ingest, paging, sorting, filtering, export, chart shaping | Optional future backing store for MCP result handles, not required for V1 |

## Architecture

### Target Shape

```text
MCP client
  -> VS Code MCP integration
  -> DBeagle MCP adapter (TypeScript)
     -> MCP policy / guardrail layer
     -> ConnectionManager
     -> DriverManager
     -> SQL parser binding
     -> Audit / history recording
     -> existing shipped drivers
        -> Trino
        -> PostgreSQL
        -> MySQL
        -> SQL Server
        -> Vertica
     -> databases

Optional future path:
  -> native result store for short-lived MCP result handles
```

### Core Architectural Rules

- V1 should add no new Rust driver layer.
- V1 should add no `mcp-server/` Cargo workspace member.
- MCP should depend on the existing `DatabaseDriver` abstraction instead of re-implementing driver quirks in another language.
- Secrets should remain inside the extension's existing secret flow and only be resolved for the specific connection being used.
- If the host integration requires a separate MCP entrypoint, that entrypoint must stay thin and delegate into the existing DBeagle runtime rather than owning its own database clients.

## Why This Shape Fits Repeated LLM Calls

LLMs often make many small tool calls in sequence. That creates two pressures:

- warm state helps: cached metadata, reused connections, and stable tool outputs reduce repeated work
- long-lived DB sessions hurt: live cursors and server-side paging create extra state, more failure modes, and more room for drift between calls

For DBeagle, that means:

- reuse the already-warm connection and metadata path in the extension runtime
- return bounded responses that fit comfortably in model context
- mark oversized results as `truncated` and push the model to narrow the query

V1 should therefore prefer bounded, repeatable responses over cursor pagination.

If later MCP usage proves we need follow-up paging across multiple calls, the better next step is a short-lived result handle backed by DBeagle's native result store, not a second live database cursor protocol.

## Abstraction Boundary

The MCP plan should treat DBeagle's existing driver contract as the single runtime boundary for current and future engines.

That means a future driver becomes MCP-capable when it:

- implements the shared `DatabaseDriver` contract
- registers in the existing driver registry
- participates in the same connection, metadata, and parser-dialect wiring as the shipped drivers

If MCP later needs extra behavior such as `EXPLAIN`, that should show up as an additive capability on the shared driver layer rather than a separate MCP-only driver trait.

## Configuration Model

### Global MCP Settings

Global MCP behavior should live under `dbeagle.mcp`.

```jsonc
{
  "dbeagle.mcp.enabled": true,
  "dbeagle.mcp.maxRowsDefault": 50,
  "dbeagle.mcp.maxRowsMax": 200,
  "dbeagle.mcp.defaultTimeoutSeconds": 60,
  "dbeagle.mcp.maxPayloadBytes": 262144,
  "dbeagle.mcp.audit": {
    "enabled": true,
    "logPath": "${workspaceFolder}/.dbeagle/mcp-audit.log",
    "sqlMode": "fingerprint"
  }
}
```

### Per-Connection MCP Settings

Per-connection MCP policy should extend the existing connection objects instead of creating a parallel `dbeagle.mcp.connections` map.

Planned shape:

```jsonc
{
  "dbeagle.connections": [
    {
      "id": "warehouse-prod",
      "name": "Warehouse",
      "driver": "postgres",
      "settings": {
        "host": "db.example.com",
        "port": 5432,
        "database": "dbeagle",
        "schema": "demo",
        "ssl": true
      },
      "activeSchemas": [
        { "catalog": "dbeagle", "schema": "demo" }
      ],
      "mcp": {
        "enabled": false,
        "maxRows": 100,
        "timeoutSeconds": 30
      }
    }
  ]
}
```

### Configuration Rules

- Global MCP enablement should not automatically expose every saved connection.
- Each connection should default to `mcp.enabled = false`.
- Per-connection overrides should only narrow or refine the global defaults.
- MCP policy should remain read-only regardless of any human UI write-mode toggle.

## Security Model

MCP should be stricter than the normal interactive extension workflow.

### Guardrails

| Area | V1 rule | Notes |
|------|---------|-------|
| Read-only | Always enforced for MCP | Independent of `dbeagle.query.blockMutations` in the human UI |
| Statement count | Exactly one statement per tool call | Avoid multi-statement ambiguity and chaining |
| Statement type | Query-like allowlist plus parser validation | Block mutation, DDL, transaction, and session-control statements |
| Connections | Only explicitly MCP-enabled connections are exposed | Disabled connections should not appear in `dbeagle_connection_list` |
| Credentials | Stay in `SecretStorage`; resolve on demand only | No bulk credential export through env vars |
| Results | Hard row, timeout, and payload caps | Truncate with an explicit status message |
| Scope | Metadata tools must honor `activeSchemas` | `query_execute` does not rewrite SQL; stronger isolation still comes from scoped/read-only DB users |
| Audit | Every MCP tool call is recorded | Default audit mode should log a SQL fingerprint or redacted form, not raw SQL |
| Failure mode | Fail loudly | No synthetic metadata, silent retries, or compatibility fallbacks |

### Important Nuance on Schema Scope

`activeSchemas` can be enforced directly for metadata-oriented MCP tools such as schema browsing and completion-related features.

For free-form SQL execution, DBeagle should document the limit clearly:

- MCP can preserve the connection's default catalog/schema context
- MCP can validate read-only behavior
- MCP should not silently rewrite arbitrary SQL to enforce scope

Because of that, the safest production posture is still:

- explicit per-connection MCP opt-in
- read-only database credentials
- scoped/default-schema connections for sensitive environments

## MCP Tool Surface

Tool names should keep the `dbeagle_` prefix.

### Phase 1 (MVP)

#### `dbeagle_connection_list`

List the saved DBeagle connections that are explicitly enabled for MCP.

**Input:** none

**Output:**

```json
{
  "connections": [
    {
      "id": "string",
      "name": "string",
      "driver": "postgres | mysql | trino | mssql | vertica",
      "host": "string",
      "port": "number",
      "defaultCatalog": "string | null",
      "defaultSchema": "string | null",
      "activeSchemaCount": "number"
    }
  ]
}
```

**Notes:**

- Disabled connections are omitted entirely.
- Passwords are never exposed.

#### `dbeagle_schema_explore`

Browse the shared metadata hierarchy already used by DBeagle: `catalog -> schema -> table/view -> column`.

**Input:**

```json
{
  "connectionId": "string",
  "catalog": "string | null",
  "schema": "string | null",
  "table": "string | null"
}
```

**Behavior:**

- no `catalog` -> list catalogs
- `catalog` only -> list schemas
- `catalog` + `schema` -> list tables and views
- `catalog` + `schema` + `table` -> list columns

**Output:**

```json
{
  "items": [
    {
      "type": "catalog | schema | table | view | column",
      "name": "string",
      "catalog": "string | null",
      "schema": "string | null",
      "table": "string | null",
      "dataType": "string | null",
      "nullable": "boolean | null"
    }
  ]
}
```

**Notes:**

- Results must respect the connection's `activeSchemas` selection.
- This tool should reuse the same metadata paths that currently back the connection tree and completion metadata.

#### `dbeagle_table_preview`

Preview a table or view through the existing driver-specific preview SQL builder and bounded query path.

**Input:**

```json
{
  "connectionId": "string",
  "catalog": "string",
  "schema": "string",
  "table": "string",
  "maxRows": "number | null"
}
```

**Output:**

```json
{
  "columns": [
    { "name": "string", "type": "string | null" }
  ],
  "rows": [
    ["value1", "value2"]
  ],
  "returnedRowCount": "number",
  "truncated": "boolean",
  "executionTimeMs": "number | null",
  "statusMessage": "string | null"
}
```

#### `dbeagle_query_execute`

Execute exactly one read-only SQL statement and return a bounded response.

**Input:**

```json
{
  "connectionId": "string",
  "sql": "string",
  "maxRows": "number | null",
  "timeoutSeconds": "number | null"
}
```

**Output:**

```json
{
  "columns": [
    { "name": "string", "type": "string | null" }
  ],
  "rows": [
    ["value1", "value2"]
  ],
  "returnedRowCount": "number",
  "truncated": "boolean",
  "executionTimeMs": "number | null",
  "statusMessage": "string | null"
}
```

**Constraints:**

- exactly one statement
- read-only only
- bounded by configured row, timeout, and payload limits
- no cursor pagination in V1

**Model guidance:**

- if the result is truncated, the assistant should narrow the query and call again
- V1 should optimize for repeated narrow calls, not broad fetches followed by server-side paging

### Deferred / Later Phases

These can build on the same architecture once the MVP is stable:

- `dbeagle_query_explain`
- `dbeagle_schema_search`
- `dbeagle_completion_resolve`
- `dbeagle_query_diagnostics`
- `dbeagle_query_history`

`dbeagle_query_history` is intentionally deferred because the current history store records execution metadata, not raw SQL text. We should decide whether MCP history should expose metadata only, SQL fingerprints, or opt-in SQL snippets before making that tool public.

### Explicitly Out of Scope

- `dbeagle_transaction_control`
- write support of any kind
- schema migrations or admin operations
- live DB cursor pagination as the default V1 interaction model
- a second MCP-only driver implementation stack

## Execution Model

### V1 Query Flow

1. Receive a tool call.
2. Resolve the selected saved connection through the existing connection manager.
3. Enforce MCP enablement and per-connection policy.
4. Parse the SQL.
5. Reject if there is more than one statement.
6. Reject if the statement is not read-only.
7. Execute through the existing driver manager.
8. Materialize a bounded response.
9. Truncate if row or payload limits are reached.
10. Record the audit entry and return the result.

### Why V1 Does Not Use Cursor Pagination

Cursor pagination sounds attractive for large results, but it is a poor default for the initial MCP surface:

- it adds cross-call server state
- it makes failures harder to reason about
- it increases drift between repeated tool calls
- it encourages broad queries instead of narrow, inspectable ones

For V1, bounded responses are safer and simpler.

If we later need cross-call follow-up paging, we should add a short-lived result handle backed by the native result store rather than exposing live DB cursor state directly.

## Implementation Plan

### Phase 1: MCP Adapter MVP

**Goals:** ship a guarded read-only MCP layer over the current runtime for all shipped drivers

1. **Extension integration**
   - [ ] Add `src/mcp/` TypeScript modules for MCP registration and tool handling
   - [ ] Wire the MCP entrypoint into the extension packaging flow
   - [ ] Keep the implementation in the existing extension/runtime path
   - [ ] Add no new Rust workspace crate

2. **Configuration and policy**
   - [ ] Add typed `dbeagle.mcp` global settings
   - [ ] Extend saved connection types with an optional `mcp` block
   - [ ] Enforce MCP-specific read-only policy independent of the human write toggle
   - [ ] Add row, timeout, and payload caps
   - [ ] Add per-connection opt-in checks
   - [ ] Add MCP audit logging

3. **Tool handlers**
   - [ ] Implement `dbeagle_connection_list`
   - [ ] Implement `dbeagle_schema_explore`
   - [ ] Implement `dbeagle_table_preview`
   - [ ] Implement `dbeagle_query_execute`
   - [ ] Reuse the existing driver manager and parser binding for all five shipped drivers

4. **Validation**
   - [ ] Unit test tool policies and result shaping
   - [ ] Integration test MCP handlers against the current driver manager abstractions
   - [ ] Run the existing local database matrix for Trino, PostgreSQL, MySQL, SQL Server, and Vertica
   - [ ] Manually verify read-only blocking even when the human UI is write-enabled

### Phase 2: Search, Explain, and Completion

- [ ] Add driver capability flags where needed for optional features such as `EXPLAIN`
- [ ] Implement `dbeagle_query_explain`
- [ ] Implement `dbeagle_schema_search`
- [ ] Implement `dbeagle_completion_resolve` by reusing the current completion metadata pipeline
- [ ] Decide whether `dbeagle_query_history` should expose metadata only, fingerprints, or opt-in SQL text

### Phase 3: Optional Stateful Follow-Up

- [ ] Add short-lived MCP result handles backed by the native result store if repeated follow-up paging proves necessary
- [ ] Add richer diagnostics only after the core query/browse flow is stable
- [ ] Add adaptive concurrency or rate limiting if real MCP usage shows it is needed

## Proposed Source Layout

```text
src/
  mcp/
    index.ts             MCP registration / integration entrypoint
    config.ts            Global MCP settings loader
    policy.ts            Read-only, statement-count, and bounds enforcement
    audit.ts             MCP audit logging
    types.ts             Tool request/response types
    tools/
      connectionList.ts
      schemaExplore.ts
      tablePreview.ts
      queryExecute.ts

test/
  mcp/
    *.test.ts            MCP policy and tool tests
```

### Expected Modified Files

- `src/types/connections.ts`
- `src/managers/connectionStorage.ts`
- `src/managers/connectionManager.ts`
- `package.json`
- `MCP.md`

There should be no new `mcp-server/` Rust crate in V1.

## Testing Strategy

### Unit Tests

- MCP config parsing
- per-connection enablement rules
- one-statement enforcement
- read-only enforcement
- row and payload truncation behavior
- tool response shaping

### Integration Tests

- query execution through the existing `DriverManager`
- metadata traversal through the existing driver metadata methods
- connection opt-in behavior
- audit logging

### Manual Checks

1. Enable MCP on one connection for each shipped driver.
2. Verify `dbeagle_connection_list` only returns enabled connections.
3. Verify `dbeagle_schema_explore` respects `activeSchemas`.
4. Verify `dbeagle_table_preview` works through existing preview SQL.
5. Verify `dbeagle_query_execute` blocks mutation attempts.
6. Verify MCP still blocks writes when the normal extension UI is in write-enabled mode.
7. Verify truncation messages are clear when limits are hit.

## Open Questions

### Resolved

| Question | Decision |
|----------|----------|
| Should MCP be a second runtime? | No. Reuse the existing DBeagle runtime and driver abstractions. |
| Should MCP allow writes later? | No. MCP stays hard read-only. |
| Which drivers are in scope? | All currently shipped drivers: Trino, PostgreSQL, MySQL, SQL Server, Vertica. |
| Should V1 use cursor pagination? | No. Use bounded responses and let the model narrow follow-up queries. |
| Should passwords be passed in bulk to a child process? | No. Keep secrets in the current on-demand secret flow. |

### Pending

1. **Host integration shape**: confirm whether the final VS Code MCP integration can stay fully in-process or requires a thin delegating entrypoint.
2. **Audit verbosity**: confirm whether the default audit mode should be fingerprint-only, redacted SQL, or optionally full SQL for local debugging.
3. **Future history exposure**: decide whether an MCP history tool should expose metadata only or some safe representation of prior SQL.

## Summary

The right MCP plan for DBeagle is not "build another database client in Rust."

It is:

- a thin MCP adapter over the current DBeagle runtime
- a hard read-only policy that is stricter than the normal interactive UI
- a shared abstraction that automatically covers all current and future drivers
- a bounded response model that works well across repeated LLM calls
