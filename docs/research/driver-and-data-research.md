# Driver, data, and persistence research

Research date: 2026-09-05. This is a proposal, not an implementation or compatibility certification. Sources below are primary documentation inspected during this research. `current` and `latest` URLs can change; pin dependency versions and source revisions when implementing.

## Finding that determines the migration

The current database connectivity is Node/TypeScript: `pg`/`pg-cursor`, `mysql2`, `tedious`, `trino-client`, and `vertica-nodejs` in `package.json`. `src/drivers/interfaces.ts` defines a useful common driver boundary. Rust supplies native results and a SQL parser, but does not currently own database connections.

Consequently, **extracting a headless runtime and rewriting drivers are independent projects**. The first can preserve all five engines. The second requires a compatibility program. Language alone does not establish end-to-end performance: network behavior, database execution, decoding, allocation, copying, sorting, and rendering all matter.

## Candidate connectivity strategy

### Follow-up: current protocols and vendor drivers

The current clients are **not all REST clients**. Source imports and installed dependency connection code show:

| Engine | Current library | Database transport |
|---|---|---|
| PostgreSQL | `pg` + `pg-cursor` | PostgreSQL wire protocol over a socket, with configured TLS |
| MySQL | `mysql2` | MySQL wire protocol over a socket, with configured TLS |
| SQL Server | `tedious` | TDS protocol |
| Vertica | `vertica-nodejs` | Socket-based database protocol, with configured TLS |
| Trino | `trino-client` | HTTP/HTTPS client protocol |

Evidence: imports in `src/drivers/*`; `node_modules/pg/lib/connection.js`, `node_modules/mysql2/lib/base/connection.js`, and `node_modules/vertica-nodejs/lib/connection.js` implement socket connections. Trino's runtime constructs HTTP/HTTPS agents. These observations describe implementation, not captured network traffic from a live query.

**ODBC/JDBC/ADBC are application interfaces; HTTP/TDS/PostgreSQL protocol describe communication with the server.** A vendor driver can expose ODBC or JDBC while still using the same server protocol as an existing library. Trino's official JDBC driver uses its HTTP-based client protocol; switching to JDBC does not turn Trino into a non-HTTP database. It does provide the project's maintained client implementation, including documented spooling support. [Trino JDBC](https://trino.io/docs/current/client/jdbc.html), [Trino client protocol](https://trino.io/docs/current/client/client-protocol.html)

A Rust ODBC route is practical:

```text
DBeagle execution service
  -> DBeagle ODBC adapter in Rust
  -> odbc-api / ODBC driver manager
  -> vendor driver shared library
  -> database's server protocol
```

`odbc-api` supplies Rust access, parameter binding, metadata and buffered rowset fetching. Prefer bounded batch buffers over fetching/converting each cell individually. Use dedicated workers for blocking driver work; async execution/cancellation support varies by driver. Dropping a Rust future must not be treated as confirmed database cancellation. Driver-manager choice, handle/thread ownership and Unicode conventions need testing with each shipped vendor library. [odbc-api](https://docs.rs/odbc-api/latest/odbc_api/)

Vendor/project choices worth evaluating:

- **SQL Server:** Microsoft's ODBC driver is a high-priority candidate. Microsoft documents macOS ARM64 support starting with 17.8, along with installation prerequisites. Validate the selected release against required macOS versions and authentication flows. [Microsoft macOS ODBC installation](https://learn.microsoft.com/en-us/sql/connect/odbc/linux-mac/install-microsoft-odbc-driver-sql-server-macos?view=sql-server-ver17)
- **Vertica:** evaluate vendor ODBC before considering a new custom protocol implementation. Its 24.2 platform documentation includes macOS/M1/M2; validate the actual downloaded binary's architecture and dependencies rather than inferring universal/native support from the broad platform table. [Vertica client support](https://docs.vertica.com/24.2.x/en/supported-platforms/client-drivers-support/), [ODBC installation](https://docs.vertica.com/24.2.x/en/connecting-to/client-libraries/client-drivers/install-config/odbc/installing-odbc/)
- **MySQL:** Oracle publishes Connector/ODBC. Compare it with the existing mysql2 implementation and ADBC/native candidates; availability of an official driver alone does not establish a speed gain. [MySQL Connector/ODBC](https://dev.mysql.com/doc/connector-odbc/en/)
- **PostgreSQL:** the project provides psqlODBC. Also consider libpq or a mature protocol-native driver depending on needed features; an ODBC layer is optional for this engine. [psqlODBC](https://odbc.postgresql.org/)
- **Trino:** use its official JDBC driver as a correctness/authentication/spooling reference. A JDBC worker requires a Java runtime, either separately managed or deliberately bundled. DataGrip itself uses JDBC drivers, which demonstrates the breadth of that ecosystem, not proof of superior performance. [Trino JDBC](https://trino.io/docs/current/client/jdbc.html), [DataGrip JDBC](https://www.jetbrains.com/help/datagrip/jdbc-drivers.html)

**Recommended design:** support protocol-native, ODBC, and ADBC implementations behind the same DBeagle capability-aware driver interface. Keep JDBC as an additional worker option if a required engine's best supported driver justifies Java distribution. This preserves shared product code without forcing every database through the same driver technology. ADBC is not universally vendor-official: maintainer provenance differs by driver.

**Recommended next experiment:** compare existing `tedious`, Microsoft's ODBC driver through Rust, and ADBC SQL Server using the same server, TLS/authentication, SQL, batch sizes and limits. Measure first-page latency, ingestion throughput, total process memory, CPU, metadata, exact types, prepared parameters, cancellation and reconnect. Then run a Vertica vendor ODBC compatibility slice, because it tests platform/distribution gaps not covered by PostgreSQL alone. For Trino, compare direct and spooling modes explicitly where supported. These experiments are proposed and have not been run.

Packaging choices belong in the design: user-installed driver discovery versus bundled drivers, allowed redistribution, matching process/library architectures, driver-manager dependencies, updates and notarization. Prefer one tested default provider per engine and an explicit advanced override; silent switching between providers can change authentication, types and transaction behavior. This follow-up increases the priority of vendor-driver experiments; it does not justify replacing working drivers without evidence.

| Engine | First headless release | Rust-hosted candidates to evaluate | Required proof before replacement |
|---|---|---|---|
| PostgreSQL | Existing pg implementation | tokio-postgres; SQLx; ADBC PostgreSQL | Cursor lifecycle, types, cancellation, TLS/custom CA, search path, metadata, transaction affinity |
| MySQL | Existing mysql2 implementation | SQLx; ADBC MySQL | Authentication variants, decimals/unsigned integers, timezone semantics, streaming, cancellation, multiple results |
| SQL Server | Existing tedious implementation | ADBC SQL Server; Tiberius; vendor ODBC through a Rust adapter | Entra/integrated auth as required, TLS on macOS, cancellation, metadata, multiple results, decimal/date types |
| Trino | Existing trino-client implementation | ADBC Trino; a deliberately scoped HTTP client | Headers/session state, authentication, nextUri lifecycle, cancellation, nested types, spooling support |
| Vertica | Existing vertica-nodejs implementation | Vendor ODBC through a Rust adapter; investigate other supported vendor routes | Apple Silicon and Intel distribution, supported auth/TLS, type mapping, cancellation, installation and redistribution |

SQLx documents PostgreSQL, MySQL/MariaDB, and SQLite support; its README says MSSQL support was removed pending a rewrite. It cannot be assumed to replace the current five-driver set. Use runtime SQL APIs for arbitrary user SQL; compile-time query macros do not solve an interactive database client's dynamic queries. [SQLx maintained repository](https://github.com/launchbadge/sqlx)

Tiberius's original repository URL now redirects to the `tiberius-rs` organization. Evaluate the maintained repository and exact release, rather than assuming old claims about Prisma ownership or maintenance remain true. Its documentation describes macOS TLS considerations. Neither a README nor a successful connection proves all of DBeagle's required semantics. [Tiberius repository](https://github.com/tiberius-rs/tiberius), [Tiberius API documentation](https://docs.rs/tiberius/latest/tiberius/)

Vertica publishes vendor client driver options, including ODBC/JDBC. A Rust host can use a non-Rust driver through an adapter. That adds native-library packaging and redistribution questions; it does not require inventing a wire-protocol implementation. Vertica's omission from the inspected ADBC table is not proof no third-party implementation exists. [Vertica client downloads](https://vertica.com/download/vertica/client-drivers/)

## ADBC is now a serious investigation candidate

The inspected stable ADBC 24 driver inventory lists PostgreSQL, MySQL/MariaDB, SQL Server, and Trino. It distinguishes Apache-, Foundry-, and vendor-maintained drivers. Drivers use a shared-library interface and can be loaded by a Rust driver manager. This could give a Rust application broad connectivity without maintaining every wire protocol itself. [ADBC drivers](https://arrow.apache.org/adbc/current/driver/index.html), [Rust driver manager](https://arrow.apache.org/adbc/current/rust/driver_manager.html)

The same inventory lists registry binaries for macOS **arm64**, Windows amd64, and Linux amd64/arm64. DBeagle currently also advertises macOS Intel. Do not assume the registry meets that target: establish a supported build or distribution route first. Audit licenses and transitive native dependencies per driver; the registry and `dbc` are independently maintained services, not an implicit Apache distribution guarantee.

Driver capability tables remain engine-specific. For example, the SQL Server driver documents parameters, transactions, metadata, and Entra authentication; the Trino and MySQL drivers have their own support tables. Treat these as shortlist evidence and verify them through DBeagle's conformance tests. [SQL Server ADBC](https://adbc-drivers.org/drivers/mssql/), [Trino ADBC](https://adbc-drivers.org/drivers/trino/), [MySQL ADBC](https://adbc-drivers.org/drivers/mysql/)

Recommendation: prototype **one PostgreSQL ADBC path and one difficult path (SQL Server or Trino)** against the existing Node implementations. Keep ADBC behind the DBeagle driver boundary. Do not make ADBC, SQLx, or a third-party driver's types the application-wide public API.

## Trino deserves a specific performance test

Trino's direct protocol submits a statement, fetches successive `nextUri` pages, and cancels by deleting `nextUri`. Its spooling protocol can move result retrieval through object storage; it requires compatible clients and cluster configuration. A Rust rewrite of the direct protocol would not automatically gain spooling throughput. Record which protocol each compared client actually uses. No spooling support claim for the candidate ADBC driver was established in this review. [Trino protocol](https://trino.io/docs/current/client/client-protocol.html), [REST API reference](https://trino.io/docs/current/develop/client-protocol.html)

## Define data fidelity before choosing a binary format

Observed: `src/native/serialization.ts` turns big integers into strings, dates into ISO strings, binary into prefixed base64 strings, and nonfinite numbers into strings. `native/src/types.rs` represents cells with `serde_json::Value`. The store internally groups values by column (`native/src/result_store/view.rs`), but this is not an Arrow typed-buffer store.

Proposed public value contract:

- Stable column ID/ordinal, display name, database type, normalized logical type, precision/scale, nullability, and timezone semantics where available.
- Lossless bigint/decimal representation; never force them through JavaScript numbers.
- Distinguish SQL NULL, empty strings, JSON null, binary, date-only, timestamp-with-zone, and timestamp-without-zone.
- Preserve original values for exports and comparisons; formatting belongs at the presentation boundary.
- Define nested/unknown types and a bounded large-cell reference; never silently lose a value because it is awkward to render.
- Preserve duplicate column names by ordinal rather than using a name-keyed object as the canonical row.

Arrow offers typed columnar arrays and IPC serialization; it is a promising internal batch/spill format when analytics and large results justify the dependency. It does not make transport through a browser bridge automatically zero-copy, and database values may still need extensions or explicit conversion. Benchmark bounded MessagePack against Arrow on the actual pipeline before replacing the current format. [Arrow format](https://arrow.apache.org/docs/format/Columnar.html)

For phase one, reuse bounded batches and the existing format behind a versioned contract. Keep high-volume results in the backend and return only visible pages. Cache view indices by result generation and sort/filter specification; the existing native `get_page_impl` and `count_rows_impl` rebuild view indices. Invalidate those caches when ingestion changes the result. Measure before implementing an Arrow/DataFusion-style local query layer.

## Driver contract must grow beyond a cancellation boolean

Proposed capability record: parameter binding, cancellation mechanism and strength, transactions/savepoints, multiple result sets, read-only transaction enforcement, EXPLAIN variants, metadata depth, bulk export, and supported auth flows. Explicitly distinguish unsupported from empty data.

Current named parameters use SQL text substitution, including a `rawSql` type in `src/query/parameters.ts`; portable typed binding is not already implemented by the shared request contract. Add values/binding capabilities deliberately, keep executable fragments separate, and run execution policy against the final SQL. Do not describe existing substitution as prepared-statement protection.

Use separate connection-profile, live-session, query, result, and transaction IDs. A transaction or temporary table needs a pinned physical connection. Pool-based stateless query APIs cannot silently promise session affinity. Reset or discard connections after cancellation or session-setting changes; do not leak human write-enabled session state to MCP.

Cancellation is best-effort at the server boundary. tokio-postgres explicitly says cancellation is racy and the server does not confirm success to its cancellation API. Model `cancel_requested` separately from a confirmed terminal state, and retain `outcome_unknown` after ambiguous network failure. Never automatically retry arbitrary mutating SQL. [tokio-postgres CancelToken](https://docs.rs/tokio-postgres/latest/tokio_postgres/struct.CancelToken.html)

## Portable profile and credential ownership

Proposed first step: inject a `ProfileStore` and `SecretProvider` into the headless runtime. Preserve the VS Code adapter for existing users; add a standalone provider that works with VS Code closed. Import existing profiles through the extension's supported secret API and write secrets directly to the destination provider. Do not parse VS Code's internal credential storage.

Share stable profile IDs and nonsecret configuration across local clients. Use optimistic revisions and atomic writes if profiles start as JSON/TOML. Prefer a small SQLite catalog once concurrent profile changes, history, and metadata persistence warrant it. Store result artifacts separately with quotas, expiry, private filesystem permissions, and explicit export. A schema cache is still potentially sensitive information.

SQLite WAL supports concurrent readers and one writer, on the same host; it is not a cross-machine profile-sharing mechanism. Remote VS Code hosts, containers, and local macOS sessions each need explicit storage/credential locations. [SQLite WAL](https://www.sqlite.org/wal.html)

A Rust credential implementation can use platform stores. Current keyring documentation recommends applications selecting specific stores use `keyring-core` plus the desired backends rather than pulling in all CLI backends. Provide a documented headless mode (for example an explicitly selected credential command or environment reference); never silently fall back to plaintext if the platform store is unavailable. Prototype access across separately signed app/CLI binaries and remote hosts. [Rust keyring documentation](https://docs.rs/keyring/latest/keyring/)

## Query policy must remain independent of UI

Default MCP to read-only, with explicit profile exposure. Schema-picker state is a browsing filter, not a database authorization boundary. Enforce actual restrictions with appropriate database accounts/roles and engine capabilities; parser policy adds another check. PostgreSQL read-only transactions explicitly allow some temporary-table behavior and are not a claim that no disk writes occur. [PostgreSQL SET TRANSACTION](https://www.postgresql.org/docs/current/sql-set-transaction.html)

Track caller identity/policy at trusted adapter entrypoints. A renderer-controlled `caller: human` field must never elevate privilege. Keep human write sessions and agent sessions separate. If agent writes are later introduced, design scoped approval, audit, transaction, and ambiguous-outcome behavior first. A generic host's tool confirmation is not a substitute for backend policy.

## Required conformance suite

Run the same driver tests against old and candidate implementations: connect/reconnect, invalid credentials, certificate validation, quoted identifiers, catalog mapping, metadata pagination, bounded reads, large and wide rows, exact decimals/bigints, NULL/nested values, timeout, cancellation, network interruption, concurrent sessions, temp tables, transactions, multiple results, export fidelity, and cleanup. Pin server versions and credentials to local fixtures. Certify features per driver and platform; do not advertise blanket parity from a smoke query.
