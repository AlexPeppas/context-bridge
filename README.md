# Context bridge (P0 prototype)

One hub on your main PC. Agents on your devboxes, in Claude Code, Copilot CLI or any harness that supports HTTP MCP servers, use it to read permitted files, annotate them, and broadcast findings to each other and to the main PC.

```
main PC:  hub on 127.0.0.1:8787  <-- devtunnel host
devbox:   devtunnel connect  -->  127.0.0.1:8787  <-- Claude / Copilot
```

The tunnel stays private to your account, and each machine also has its own token.

## Set up the main PC

Needs Node.js 22.13 or later and the `devtunnel` CLI. In PowerShell, from this folder:

```powershell
node bridge.mjs init
powershell -ExecutionPolicy Bypass -File "$HOME\.context-bridge\setup\main-pc.ps1"

node bridge.mjs add-machine devbox-1
node bridge.mjs add-machine devbox-2
node bridge.mjs share notes "$HOME\bridge-test" --machines devbox-1,devbox-2
```

Start with a test folder, not real private files. The setup script says the hub did not answer until the hub is running; that is expected here.

Create the tunnel once:

```powershell
devtunnel user login
devtunnel create context-bridge
devtunnel port create context-bridge -p 8787 --protocol http
```

Then keep these running, each in its own window. If `create` printed a longer tunnel ID, use that one everywhere.

```powershell
node bridge.mjs hub
devtunnel host context-bridge
```

Do not add `--allow-anonymous`. Dev tunnels expire after at most 30 days, so you may need to create it again.

## Set up each devbox

Needs the `devtunnel` CLI, plus Claude Code or Copilot CLI. Node is not needed for the bridge.

1. Sign in with the same account and leave the tunnel connected:
   ```powershell
   devtunnel user login
   devtunnel connect context-bridge
   ```
2. Copy that devbox's script from `~\.context-bridge\setup\` on the main PC, run it, then delete both copies. It holds the devbox's token.
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\devbox-1.ps1
   ```
   It should end with "Hub reached".
3. Restart any open Claude or Copilot session.

The script adds the MCP server to Claude Code and Copilot CLI for your user. For Claude Code it also adds three hooks to `settings.json` (after saving a copy as `settings.json.before-context-bridge`) that tell a running session when something new arrives. Those hooks send the hub each hook event, including tool output; the hub uses only the session id and event name and stores neither prompts nor tool output.

## Try it

1. On devbox-1: "Use the context bridge to read the test file on my main PC, add a note to it, and broadcast a finding about it."
2. On devbox-2, in a different harness if you can: "Anything new from my other machines?"

`node bridge.mjs log` on the main PC shows every read, note and message, including refused ones.

## What agents can do

| Tool | Does |
|---|---|
| `list_files`, `read_file` | Read files you shared with that machine. Office files and PDFs are downloaded instead. |
| `annotate` | Attach a note to a file or finding. The file is never changed. |
| `publish_finding` | Broadcast to every machine, or to named ones. |
| `search_findings` | Search what any machine published to this one. |
| `send_message`, `check_inbox` | Talk to one machine, one agent, or all. |
| `ask_private` | Ask about files that are not shared. The question waits on the main PC, where an agent is told to get your yes before replying. |

`add-machine <name> --isolated` is for experiments: that box can publish, but receives only replies to its own messages.

Findings are also saved as Markdown in `~\.context-bridge\findings`.

## Limits

- **Sharing is the permission.** An agent that can read a file sends its contents to that agent's model provider, and nothing technical stops it from repeating them in a finding. Share private folders narrowly.
- `ask_private` relies on the agent on the main PC following the instruction to ask you. The hub does not enforce the approval.
- Tokens are stored in plain text in each machine's harness config. `remove-machine` revokes one immediately.
- If the main PC sleeps or the hub stops, nothing is queued on the devboxes.
- Only Claude Code sessions get new-item notices. Other harnesses see new items when they call `check_inbox`.
- Files on a devbox cannot be read from elsewhere. The agent there has to publish what matters.
- Cloud sessions (Claude project cloud threads, Copilot cloud agent) cannot reach the hub. Sessions running on the PC or a devbox can.

## Develop

`npm install`, `npm test`, `npm run build` (writes `dist/bridge.mjs`).
