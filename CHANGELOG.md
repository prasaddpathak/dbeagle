# Changelog

All notable changes to DBeagle will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.0.1] - 2026-04-11

### Added

- initial preview release packaging for the VS Code Marketplace
- read-only database exploration for Trino, PostgreSQL, MySQL, Microsoft SQL Server, and Vertica
- streamed results, detached result panels, charting, query parameters, and query outline support
- VS Code host smoke tests and Docker-backed driver integration coverage

### Changed

- moved Trino headers from settings storage into VS Code `SecretStorage`
- tightened webview CSP headers and Marketplace packaging validation
- added `darwin-arm64` release packaging for Apple Silicon
