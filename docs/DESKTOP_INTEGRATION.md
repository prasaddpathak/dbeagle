# Desktop runtime boundary

The commercial desktop application is maintained in [prasaddpathak/dbeagle-app](https://github.com/prasaddpathak/dbeagle-app). This repository remains the MIT-licensed source for the CLI, MCP server, VS Code extension, database drivers, SQL parser, result engine, and runtime protocol.

`npm run package:cli` produces an operating-system and architecture-specific runtime directory plus a compressed archive and SHA-256 sidecar. Each directory contains `BUILD.json`; clients must validate `BUILD.json.target` and `BUILD.json.doctor.protocolVersion` before bundling or launching it.

Desktop builds consume the public runtime as a versioned release input. They must not import this repository through relative filesystem paths or assume a sibling checkout. The desktop repository owns its copied protocol type snapshot and keeps it synchronized through protocol compatibility tests.

Profiles may use the same on-disk format, but each process owns its live connections, queries, and result stores. Installing or running the commercial app is never required for CLI, MCP, or VS Code use.
