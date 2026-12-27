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

To check the bridge on this PC first, run `node tests\smoke\smoke.mjs`. It takes a few seconds, uses a temporary bridge of its own, and ends with `ALL PASSED`. See `tests\smoke\README.md`.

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

If that machine sets `HTTP_PROXY`, also set `NO_PROXY` to include `127.0.0.1,localhost`, or Claude and Copilot may send bridge calls to the proxy. The script already covers curl.

The script adds the MCP server to Claude Code and Copilot CLI for your user. For Claude Code it also adds three hooks to `settings.json` (after saving a copy as `settings.json.before-context-bridge`) that tell a running session when something new arrives. Those hooks send the hub each hook event, including tool output; the hub uses only the session id and event name and stores neither prompts nor tool output.

## Try it

1. On devbox-1: "Use the context bridge to read the test file on my main PC, add a note to it, and broadcast a finding about it."
2. On devbox-2, in a different harness if you can: "Anything new from my other machines?"

`node bridge.mjs log` on the main PC shows every read, note and message, including refused ones.

To hand something over, on devbox-1: "Push this branch, then hand over plan.docx and a short handover note to devbox-2, pointing at the branch." On devbox-2: "Pick up the handover from devbox-1 and save its documents here."

## Update from an earlier version

Stop the hub, replace this folder with the new one, and start the hub again. Your machines, shares and findings are kept, and the devboxes need no changes. Restart open agent sessions so they see new tools.

## Approve private answers

When an agent on the main PC proposes an answer, the hub window shows the question and the exact answer. Type `approve 12` or `deny 12` there (`pending` shows the list again). There is no tool or command an agent can call to approve. The asking devbox gets the answer, or a note that you declined, in its inbox.

## What agents can do

| Tool | Does |
|---|---|
| `list_files`, `read_file` | Read files you shared with that machine. Office files and PDFs are downloaded instead. |
| `annotate` | Attach a note to a file or finding. The file is never changed. |
| `publish_finding` | Broadcast to every machine, or to named ones. |
| `search_findings` | Search findings and handovers sent to this machine, including the text of text documents. |
| `hand_over` | Send documents of any type, a note, or a pointer to a pushed Git branch to one machine or all of them. The receiver reads or saves them. |
| `send_message`, `check_inbox` | Talk to one machine, one agent, or all. |
| `ask_private` | Ask about files that are not shared. The question waits on the main PC, where an agent proposes an answer with `answer_private` and the hub holds it until you approve. |

`add-machine <name> --isolated` is for experiments: that box can publish, but receives only replies to its own messages.

Findings are also saved as Markdown in `~\.context-bridge\findings`.

## Tool reference

Every tool takes an optional `agent` (letters, digits, `_ . -`, default `default`). `to` values are `"all"`, `"devbox-2"` or `"devbox-2/agent"`. Refused calls return an MCP result with `isError: true`.

| Tool | Inputs (`?` = optional) |
|---|---|
| `list_files` | `path?` |
| `read_file` | `path` (`share/file` or `document:<id>`), `offset?`, `limit?` |
| `annotate` | `file` or `finding` (finding or handover id), `line?`, `note` |
| `publish_finding` | `title`, `body`, `evidence?`, `confidence?` (low, medium, high), `tags?`, `to?` (list, default `["all"]`) |
| `hand_over` | `title`, `note`, `to` (list), and at least one of `uploads?` (list of document numbers), `texts?` (list of `{name, text}`), `git?` (`{repo, branch, commit?}`); `tags?` |
| `search_findings` | `query?`, `limit?` |
| `send_message` | `to` (one value), `text`, `reply_to?` |
| `check_inbox` | `include_read?` |
| `ask_private` | `question`, `reason` |
| `answer_private` | `question` (id), `answer`; main PC only |

Files move over plain HTTP on the same address, with the same `Authorization: Bearer <token>` header:

| Request | Does |
|---|---|
| `PUT /documents/<file name>` | Upload. Returns 201 and `Uploaded as document <id>...`; pass the id to `hand_over`. |
| `GET /documents/<id>` | Download a handed-over document. |
| `GET /files?path=<share/file>` | Download a shared file. |

## Check what happened

```powershell
node bridge.mjs log --json --after 0 --limit 1000
```

This prints one JSON object per line, oldest first. It works while the hub is running:

```json
{"id":7,"at":"2026-12-27T17:40:00.000Z","machine":"devbox-1","agent":"claude","action":"hand_over","detail":"Treatment B -> devbox-2","item":12,"allowed":true,"error":null,"client":"..."}
```

- `action` is the tool name, or `upload`, `download`, `notice` (a hook told a session about new items), `approve`, `deny`, or `connect` (an unknown token was refused; `machine` is null).
- `item` is the id of what the call created or answered. A `check_inbox` entry that returned something has the detail `items 12, 11`, so sending and receiving can be matched by id.
- `client` is the caller's user agent, as claimed by the caller. `agent` is also self-declared. `machine` is proven by the token.
- Without `--after` you get the latest entries.

For scripted tests: set `CONTEXT_BRIDGE_HOME` to an empty folder and use `init --port <port> --json` and `add-machine <name> --json`, which print `{machine, token, script}`. Approvals can be written to the hub process's standard input.

## Limits

- **Sharing is the permission.** An agent that can read a file sends its contents to that agent's model provider, and nothing technical stops it from repeating them in a finding. Share private folders narrowly.
- The hub holds every `answer_private` until you type `approve <question>` in the hub window. That covers answers sent the proper way: an agent on the main PC that ignores its instructions could still put private details in an ordinary message, or change the bridge's own files.
- Tokens are stored in plain text in each machine's harness config. `remove-machine` revokes one immediately.
- If the main PC sleeps or the hub stops, nothing is queued on the devboxes.
- Only Claude Code sessions get new-item notices. Other harnesses see new items when they call `check_inbox`.
- Files on a devbox cannot be read from elsewhere. The agent there has to hand them over.
- A handed-over document is a copy, up to 100 MB. Later edits need a new handover. Copies stay in `~\.context-bridge\documents` on the main PC until you delete them.
- The hub does not check that a branch in a handover was really pushed.
- Cloud sessions (Claude project cloud threads, Copilot cloud agent) cannot reach the hub. Sessions running on the PC or a devbox can.

## Develop

`npm install`, `npm test`, `npm run build` (writes `dist/bridge.mjs`). Before publishing a build, run `node tests/smoke/smoke.mjs --bridge dist/bridge.mjs`.
