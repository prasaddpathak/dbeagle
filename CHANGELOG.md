# Changelog

All notable changes to DBeagle will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Fixed

- Trino results no longer drop the rows that arrive with the submission response, and the final batch is no longer read twice — both because `trino-client` never yields the first response and returns the last one again at the end

## [0.4.0] - 2027-01-02

### Added

- results can now be as large as 4 GB instead of 256 MB. About 128 MB stays in memory; the rest goes to temporary files that no other user can open, that disappear with the result or the process, and that always leave 2 GB of the disk free. This also applies to the VS Code extension. `DBEAGLE_RESULT_MEMORY_MB` and `DBEAGLE_RESULT_DISK_MB` change the limits
- `result.page` takes `maxBytes` and then always fits in one message, however wide the rows are; `result.cell` reads a long value in parts, and column profiles and filters can refer to one by its row

### Changed

- sorting long text is up to five times faster and no longer needs memory for the whole column; profiling a column of long text is two to five times faster
- exports, column profiles and bounded pages run on a worker thread, so other queries carry on and can be cancelled meanwhile
- the first query on a new Trino connection no longer waits for a complete health check, which saves four or more network round trips
- PostgreSQL rows are read by a small cursor of our own on `pg`'s public interface, which replaces `pg-cursor` and the use of its internals. The SQL Server text reader falls back to the library's own if that changes, and a query fails rather than return a rounded number or date

### Fixed

- `COPY ... TO STDOUT` and `COPY ... FROM STDIN` on PostgreSQL, and `COPY ... FROM STDIN` on Vertica, ended the whole runtime; they now return an error
- a Trino query whose connection drops is now cancelled on the server even when the first attempt goes out on a dead connection
- an export that runs out of disk space reports it and leaves an existing file as it was, instead of leaving part of the rows in a file that looked complete

### Security

- updated the test, packaging and VS Code smoke-test tools, which clears 87 of 91 known vulnerabilities in them. None were in shipped packages

## [0.3.1] - 2027-01-01

### Changed

- results take far less memory: 100 KB rows that follow thousands of narrow ones now peak at about 90 MB instead of 860 MB on PostgreSQL, and ordinary 100,000-row results take less than half of what they did. Rows are handed over as they arrive, pages of wide rows are smaller, and stored text of 1 KB or more is compressed
- memory goes back to the system within about two seconds after a large result is released; long-running `serve` processes restart themselves once at launch on macOS to allow this, unless `MallocLargeCache` is already set

### Fixed

- a Trino query whose result grows too large is now cancelled on the server instead of staying there with its memory

## [0.3.0] - 2027-01-01

### Added

- added a server-side cancel for Vertica and Trino, and for MySQL when a query times out, so stopped queries no longer keep running on the database
- added the standalone CLI, read-only MCP server, supervised runtime protocol, and portable runtime archives
- extracted reusable Rust result storage and SQL parsing crates
- added `sql.suggest` and `metadata.invalidate` to the private runtime protocol: suggestions answer from a per-connection metadata cache and load only what the SQL engine reports missing, in the background (needs a parser bundle with the suggestion engine; not available to MCP)

### Changed

- made 100,000-row results load 1.5 to 3.4 times faster on PostgreSQL, MySQL, SQL Server, Vertica and Trino on a local server by encoding each page once; rows can be paged sooner while the query is still running, and Trino also reads one page ahead and uses no compression on a local server
- dates and timestamps are shown exactly as the database writes them, including microseconds; filters saved against the old form need updating
- column types now carry the database's own type names for MySQL, SQL Server and Vertica
- made sorting large results faster by parsing each sort key once, and made numeric column min/max parallel
- kept the four most recently used sorted or filtered views of each result (at most 24 MiB of row indices, always at least one), so switching sorts or paging after a column profile no longer re-sorts
- freed a result's native memory as soon as it is released, expires or the runtime shuts down, instead of waiting for JavaScript garbage collection
- changed result expiry to 30 minutes after the last page, stats, chart, profile or export request rather than 30 minutes after completion; status checks do not count, and expired results are freed without waiting for another request
- kept this repository focused on the free MIT-licensed CLI, MCP server, VS Code extension, and shared runtime
- moved the commercial Tauri desktop product and its release workflow to `prasaddpathak/dbeagle-app`
- PostgreSQL results now arrive far faster over slow networks: the first read is one page, later reads grow to about 4 MiB (at most 10,000 rows) instead of one page per round trip; page order, row limits, truncation and the result memory quota are unchanged
- the VS Code extension now needs VS Code 1.101 or later, because the updated SQL Server library needs Node 22

### Security

- updated the MySQL, SQL Server, MCP, HTTP and validation libraries to versions without known vulnerabilities, including a MySQL SQL injection under `NO_BACKSLASH_ESCAPES`

### Fixed

- a MySQL server error or timeout, even a mistyped table name, no longer ends the runtime process
- running several SELECT statements together on Vertica reports an error instead of ending the runtime process
- PostgreSQL and MySQL dates no longer show the previous day in time zones ahead of UTC
- MySQL statements that return no rows are no longer reported as failed after they were saved
- decimal columns sort and filter as numbers on MySQL and Vertica, and can be charted
- range filters no longer keep NULL rows
- 64-bit integers, decimals and money values are no longer rounded
- a Trino result of exactly the row limit is no longer marked as truncated, and a trailing semicolon is accepted
- column suggestions appear for table names typed in any capitalisation
- the query after a truncated PostgreSQL or MySQL result no longer waits for a new connection
- SQL parser errors show their message
- stop cancelled work before submitting SQL, prevent delayed cancellations reaching another borrower and keep PostgreSQL reads within the row limit plus one
- discard pending suggestions when a connection profile changes and offer NOT after IS
- dispose results once even when releases overlap and reject new stores during shutdown
- omit the build machine’s absolute path from the packaged runtime manifest
- bound recursion when estimating the size of deeply nested JSON results
- a PostgreSQL connection that drops during a query, metadata load, health check or cancel no longer ends the runtime process: the call fails with a clear message, the broken connection is discarded and the next query works
- query timeouts and cancels now end calls on a PostgreSQL server that has stopped answering, by destroying the connection after a short grace period; no limit applies when the timeout is 0 and nothing is cancelled
- `query.cancel`, `result.release`, disconnect and shutdown no longer wait for ever on an unresponsive server, and no runtime process is left behind
- fixed MySQL queries that ran for ever after a dropped connection, and SQL Server metadata calls and Vertica health checks that ignored the timeout on a silent server

## [0.2.0] - 2026-12-31

### Added

- Added SQL suggestions for incomplete statements to the WebAssembly parser. The new suggest and suggest_apply_metadata exports support PostgreSQL, MySQL, SQL Server, Trino and Vertica. The existing completion API is unchanged.

## [0.1.4] - 2026-12-31

### Fixed

- PostgreSQL returns true and false as booleans even when Vertica is loaded. PostgreSQL bytea remains hex text and Vertica parsing is unchanged.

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
