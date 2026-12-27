# Context bridge

Shares permitted files, documents and findings between agents on a main PC and its devboxes, over MCP and a private dev tunnel.

- **Asked to install, connect or set up this machine:** follow [INSTALL.md](INSTALL.md), starting with its rules for agents.
- **Asked to use the bridge:** its tools appear in your session as the MCP server `context-bridge`. See the tool reference in [README.md](README.md).
- **Asked to change the code:** edit `src/`, then run `npm run build`, `npm test`, `npm run smoke` and `npm run test:install`. `bridge.mjs` and `connect.ps1` are built files; commit them, never edit them. PowerShell files must work in Windows PowerShell 5.1 and stay plain ASCII.
