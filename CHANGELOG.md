# Changelog

All notable changes to DBeagle will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Added

- added the standalone CLI, read-only MCP server, supervised runtime protocol, and portable runtime archives
- extracted reusable Rust result storage and SQL parsing crates
- added a token-based SQL suggestion engine to the parser crate (`suggest` and `suggest_apply_metadata` WASM exports): context-aware tables, columns, CTEs, aliases, functions and keywords for PostgreSQL, MySQL, SQL Server, Trino and Vertica, working on unfinished SQL and reporting which metadata to load; the existing completion API is unchanged
- added `sql.suggest` and `metadata.invalidate` to the private runtime protocol: suggestions answer from a per-connection metadata cache and load only what the SQL engine reports missing, in the background (needs a parser bundle with the suggestion engine; not available to MCP)

### Changed

- made sorting large results faster by parsing each sort key once, and made numeric column min/max parallel
- kept the four most recently used sorted or filtered views of each result (at most 24 MiB of row indices, always at least one), so switching sorts or paging after a column profile no longer re-sorts
- freed a result's native memory as soon as it is released, expires or the runtime shuts down, instead of waiting for JavaScript garbage collection
- changed result expiry to 30 minutes after the last page, stats, chart, profile or export request rather than 30 minutes after completion; status checks do not count, and expired results are freed without waiting for another request
- kept this repository focused on the free MIT-licensed CLI, MCP server, VS Code extension, and shared runtime
- moved the commercial Tauri desktop product and its release workflow to `prasaddpathak/dbeagle-app`
- PostgreSQL results now arrive far faster over slow networks: the first read is one page, later reads grow to about 4 MiB (at most 10,000 rows) instead of one page per round trip; page order, row limits, truncation and the result memory quota are unchanged

### Fixed

- stop cancelled work before submitting SQL, prevent delayed cancellations reaching another borrower and keep PostgreSQL reads within the row limit plus one
- discard pending suggestions when a connection profile changes and offer NOT after IS
- dispose results once even when releases overlap and reject new stores during shutdown
- omit the build machine’s absolute path from the packaged runtime manifest
- bound recursion when estimating the size of deeply nested JSON results
- a PostgreSQL connection that drops during a query, metadata load, health check or cancel no longer ends the runtime process: the call fails with a clear message, the broken connection is discarded and the next query works
- query timeouts and cancels now end calls on a PostgreSQL server that has stopped answering, by destroying the connection after a short grace period; no limit applies when the timeout is 0 and nothing is cancelled
- `query.cancel`, `result.release`, disconnect and shutdown no longer wait for ever on an unresponsive server, and no runtime process is left behind
- fixed MySQL queries that ran for ever after a dropped connection, and SQL Server metadata calls and Vertica health checks that ignored the timeout on a silent server
- PostgreSQL boolean columns now arrive as `true`/`false` instead of the text `t`/`f` (the Vertica driver was overwriting the type parsers both shared); result pages, filters, CSV/JSON exports and CLI output change accordingly, while `bytea` stays hex text and Vertica results are unchanged

## [0.1.3] - 2026-04-12

### Fixed

- stopped the add-connection password field from losing focus on every key press by avoiding a full webview rerender during password input
- added regression coverage for password input rerender behavior and stored-password toggle syncing in the connection webview helpers

## [0.1.2] - 2026-04-11

### Fixed

- switched the Marketplace README header image to a public hosted asset so it renders correctly while the repository remains private

## [0.1.1] - 2026-04-11

### Changed

- refreshed the Marketplace README to reflect the current DBeagle experience, optional read-only mode, and supported workflows
- updated Marketplace branding assets and fixed the header and icon logo exports
- pointed the extension homepage and README links to `dbeagle.fyi`

## [0.1.0] - 2026-04-11

### Added

- read-only database exploration inside VS Code
- connection and query support for Trino, PostgreSQL, MySQL, Microsoft SQL Server, and Vertica
- streamed results with filtering, sorting, detached panels, and charting
- query outline, parameters, scratch files, and secure credential storage
