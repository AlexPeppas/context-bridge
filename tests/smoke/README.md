# Smoke test

Checks a build of the context bridge on one machine, in a few seconds. It needs no devbox and no dev tunnel. It uses a temporary bridge on a free port, so an installed bridge and your Claude and Copilot settings are not touched.

Needs Node.js 22.13 or later. From the `context-bridge` folder, in PowerShell:

```powershell
node tests\smoke\smoke.mjs
```

It ends with `ALL PASSED` (exit code 0) or `NOT PASSED` (exit code 1), and prints the path of a JSON report with the hub's access log.

To also have real agents make the calls, use the ones you have signed in. This uses a little of your model quota:

```powershell
node tests\smoke\smoke.mjs --agent claude,copilot
```

## What counts as proof

Checks compare what was sent with what the hub recorded and what the other machine received: access log entries, database rows, SHA-256 hashes, and random values made for each run. What an agent says is never used.

In the agent check, one agent runs as devbox-1 and a second as devbox-2. A random value is written to a file only devbox-1 may read, and neither prompt contains it. The check passes only if the hub holds a message from devbox-2 with that value.

"Every listed tool was called" reads the tool list from the hub, so a new tool fails the test until it has a check.

## Not covered

- Dev tunnels and separate machines. The integration test covers those.
- Whether `claude mcp add` and `copilot mcp add` accept what the setup script passes. The script runs for real, in a throwaway home folder, but with stand-ins for both commands.
- Codex.

## Options

- `--bridge <path>`: test another bridge program. Without it, the test uses `target/release` or else the installed program
- `--keep`: keep the temporary files, which include the test hub's tokens

`lib.mjs` holds the reusable parts: an MCP client for one machine, a reader for the hub's records, and a runner for live agents.
