<p align="center">
  <img src="resources/marketplace/readme-header.png" alt="DBeagle" width="320" />
</p>

<h1 align="center">DBeagle</h1>

<p align="center"><strong>Fast, read-only SQL exploration in VS Code.</strong></p>

<p align="center">Preview release for developers and data engineers who want safer production access, responsive large-result exploration, and a workflow that stays inside the editor.</p>

## Install

Install DBeagle from the VS Code Marketplace, or install a local VSIX during preview validation:

```bash
code --install-extension dbeagle-<target>.vsix
```

The preview release currently supports:

- macOS: `darwin-x64`, `darwin-arm64`
- Linux: `linux-x64`
- Windows: `win32-x64`

Virtual workspaces are not supported in this preview release.

## Quick Start

1. Open the `DBeagle` view container in the Activity Bar.
2. Select `Add Connection`.
3. Choose a driver and enter the host, port, and database or catalog details.
4. Save the connection or use `Save and Connect`.
5. Open a SQL, Trino, PostgreSQL, MySQL, MSSQL, or TSQL editor and run `DBeagle: Run Query`.

## What DBeagle Is For

DBeagle is built for fast, focused database exploration:

- read-only query validation before execution
- streamed result ingestion with paging, filtering, sorting, and export
- table previews from the connection tree
- result panels that stay attached to the editor or detach into their own panel
- charting for finalized result sets
- secure password storage via VS Code `SecretStorage`

The preview release ships runtime support for:

- Trino
- PostgreSQL
- MySQL
- Microsoft SQL Server
- Vertica

## Why It Exists

Most SQL workflows in VS Code force a tradeoff:

- lightweight extensions often struggle once result sets grow
- desktop clients break the flow between code, queries, and investigation
- write-capable tools add risk when you only need safe inspection

DBeagle is intentionally narrow. It is not a database admin tool, a BI dashboard, or a general-purpose write client. The product goal is safer, faster, read-only exploration.

## How It Stays Responsive

DBeagle uses a hybrid extension architecture:

- TypeScript handles the VS Code extension host, connection flows, and editor integration
- Rust handles performance-sensitive result ingestion, paging, filtering, sorting, chart shaping, and export
- a Rust SQL parser compiled to WebAssembly handles splitting, read-only checks, completion context, and outline support

If you want more implementation detail, see [DESIGN.md](./DESIGN.md).

## Security Notes

- DBeagle blocks mutating SQL by default.
- Passwords are stored in VS Code `SecretStorage`.
- Trino headers are stored in `SecretStorage` instead of workspace settings.
- Webviews use nonce-based scripts with a restrictive CSP.

## Development

```bash
npm ci
npm run test:baseline
```

Useful commands:

- `npm run test:vscode`
- `npm run package:preflight`
- `npm run bench:rust`
- `npm run test:local:up`
- `npm run test:local:seed`
- `npm run test:local:down`

`npm run test:baseline` runs the current validation gate: lint, typecheck, Rust workspace tests, Vitest coverage, and the extension build.

For packaging and local database validation details, see:

- [TESTING.md](./TESTING.md)
- [test/local/README.md](./test/local/README.md)
- [ROADMAP.md](./ROADMAP.md)

## Support

Need help, want to report a bug, or want to suggest an improvement? See [SUPPORT.md](./SUPPORT.md).

## License

[MIT](./LICENSE)
