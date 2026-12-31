# Context bridge

Shares permitted files, documents and findings between agents on a main PC and its devboxes, over MCP and a private dev tunnel.

- **Asked to install, connect or set up this machine:** follow [INSTALL.md](INSTALL.md), starting with its rules for agents.
- **Asked to use the bridge:** its tools appear in your session as the MCP server `context-bridge`. See the tool reference in [README.md](README.md).
- **Asked to change the code:** edit `src/`, raise `version` in `Cargo.toml`, then run `cargo build --release`, `cargo test`, `cargo clippy --all-targets`, `node tests/smoke/smoke.mjs`, `node tests/setup/setup.mjs` and `node tests/install/install.mjs`. `connect.ps1` is also embedded in the program, so rebuild after changing it. PowerShell files must work in Windows PowerShell 5.1 and stay plain ASCII.
