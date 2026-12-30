# Changelog

All notable changes to DBeagle will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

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
