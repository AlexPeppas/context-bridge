# Context bridge (P0 prototype)

One hub on your main PC. Agents on your devboxes, in Claude Code, Copilot CLI or any harness that supports HTTP MCP servers, use it to read permitted files, hand documents to each other, and broadcast findings.

It does not replace Git. Code and experiment results travel as pushed branches; the bridge carries the documents around them and can point to a branch.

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

To hand something over, on devbox-1: "Push this branch, then hand over plan.docx and a short handover note to devbox-2, pointing at the branch." On devbox-2: "Pick up the handover from devbox-1 and save its documents here."

## Update from an earlier version

Stop the hub, replace this folder with the new one, and start the hub again. Your machines, shares and findings are kept, and the devboxes need no changes. Restart open agent sessions so they see new tools.

## What agents can do

| Tool | Does |
|---|---|
| `list_files`, `read_file` | Read files you shared with that machine. Office files and PDFs are downloaded instead. |
| `annotate` | Attach a note to a file or finding. The file is never changed. |
| `publish_finding` | Broadcast to every machine, or to named ones. |
| `search_findings` | Search findings and handovers sent to this machine, including the text of text documents. |
| `hand_over` | Send documents of any type, a note, or a pointer to a pushed Git branch to one machine or all of them. The receiver reads or saves them. |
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
- Files on a devbox cannot be read from elsewhere. The agent there has to hand them over.
- A handed-over document is a copy, up to 100 MB. Later edits need a new handover. Copies stay in `~\.context-bridge\documents` on the main PC until you delete them.
- The hub does not check that a branch in a handover was really pushed.
- Cloud sessions (Claude project cloud threads, Copilot cloud agent) cannot reach the hub. Sessions running on the PC or a devbox can.

## Develop

`npm install`, `npm test`, `npm run build` (writes `dist/bridge.mjs`).
