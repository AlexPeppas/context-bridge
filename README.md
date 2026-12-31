# Context bridge (P0 prototype)

One hub on your main PC. Agents on your devboxes, in Claude Code, Copilot CLI, Codex or any harness that supports HTTP MCP servers, use it to read permitted files, hand documents to each other, and broadcast findings.

It does not replace Git. Code and experiment results travel as pushed branches; the bridge carries the documents around them and can point to a branch.

```
main PC:  hub on 127.0.0.1:8787  <-- devtunnel host
devbox:   devtunnel connect  -->  127.0.0.1:8787  <-- Claude / Copilot
```

The tunnel stays private to your account, and each machine also has its own token.

## Install

Clone this repository on the main PC and on each devbox, then run one command on each. [INSTALL.md](INSTALL.md) has the details, and is written so that an agent can follow it.

```powershell
# Main PC
powershell -ExecutionPolicy Bypass -File .\install.ps1 main
node bridge.mjs invite devbox-1

# Devbox, using the invite printed above
powershell -ExecutionPolicy Bypass -File .\install.ps1 devbox -Invite <invite>
```

This connects Claude Code, Copilot CLI and Codex, whichever are on that machine. The repository holds no tokens: each invite works once, for 24 hours, and the devbox trades it for its own token through the private tunnel.

## Try it

1. On devbox-1: "Use the context bridge to read the test file on my main PC, add a note to it, and broadcast a finding about it."
2. On devbox-2, in a different harness if you can: "Anything new from my other machines?"

`node bridge.mjs log` on the main PC shows every read, note and message, including refused ones.

To hand something over, on devbox-1: "Push this branch, then hand over plan.docx and a short handover note to devbox-2, pointing at the branch." On devbox-2: "Pick up the handover from devbox-1 and save its documents here."

## Update

On the main PC, run `git pull`, close the hub window, and run `start.ps1`. Machines, shares and findings are kept. On a devbox, run `git pull` and `install.ps1 devbox` (no invite needed), then restart open agent sessions.

## Approve private answers

When an agent on the main PC proposes an answer, the hub window shows the question and the exact answer. Type `approve 12` or `deny 12` there (`pending` shows the list again). There is no tool or command an agent can call to approve. The asking devbox gets the answer, or a note that you declined, in its inbox.

## What agents can do

| Tool | Does |
|---|---|
| `list_files`, `read_file` | Read files you shared with that machine, or a finding in full. Office files and PDFs are downloaded instead. |
| `annotate` | Attach a note to a file or finding. The file is never changed. |
| `publish_finding` | Broadcast to every machine, or to named ones. |
| `search_findings` | Search findings and handovers sent to this machine, including the text of text documents. Long ones are shortened. |
| `hand_over` | Send documents of any type, a note, or a pointer to a pushed Git branch to one machine or all of them. The receiver reads or saves them. |
| `send_message`, `check_inbox` | Talk to one machine, one agent, or all. |
| `ask_private` | Ask about files that are not shared. The question waits on the main PC, where an agent proposes an answer with `answer_private` and the hub holds it until you approve. |

`add-machine <name> --isolated` is for experiments: that box can publish, but receives only replies to its own messages.

Agents don't have to think of searching. In Claude Code and Copilot CLI, a new session gets the titles of the latest 20 findings from other machines. While the agent works, the hub compares your prompts, its web searches and the errors of failed commands with the findings, and names up to two that match, each once per session. It matches words, not meaning, so it misses findings that describe the same thing differently. Isolated machines get none of this.

Findings are also saved as Markdown in `~\.context-bridge\findings`.

## Tool reference

Every tool takes an optional `agent` (letters, digits, `_ . -`, default `default`). `to` values are `"all"`, `"devbox-2"` or `"devbox-2/agent"`. Refused calls return an MCP result with `isError: true`.

| Tool | Inputs (`?` = optional) |
|---|---|
| `list_files` | `path?` |
| `read_file` | `path` (`share/file` or `finding:<id>` or `document:<id>`), `offset?`, `limit?` |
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

- `action` is the tool name, or `upload`, `download`, `notice` (a hook told a session about new items), `recent` (it listed recent findings at the start of a session), `hint` (it pointed to findings that match the work), `approve`, `deny`, `join` (a devbox used an invite), or `connect` (an unknown token was refused; `machine` is null).
- `item` is the id of what the call created or answered. A `check_inbox` entry that returned something has the detail `items 12, 11`, so sending and receiving can be matched by id.
- `client` is the caller's user agent, as claimed by the caller. `agent` is also self-declared. `machine` is proven by the token.
- Without `--after` you get the latest entries.

For scripted tests: set `CONTEXT_BRIDGE_HOME` to an empty folder and use `init --port <port> --json` and `add-machine <name> --json`, which print `{machine, token, script}`. Approvals can be written to the hub process's standard input.

## Limits

- **Sharing is the permission.** An agent that can read a file sends its contents to that agent's model provider, and nothing technical stops it from repeating them in a finding. Share private folders narrowly.
- The hub holds every `answer_private` until you type `approve <question>` in the hub window. That covers answers sent the proper way: an agent on the main PC that ignores its instructions could still put private details in an ordinary message, or change the bridge's own files.
- Tokens are stored in plain text in each machine's harness config. `remove-machine` revokes one immediately.
- If the main PC sleeps or the hub stops, nothing is queued on the devboxes.
- Claude Code and Copilot CLI sessions are told about new items at session start, on each prompt and after tool calls. An idle session is told at your next prompt. Codex sees new items when it calls `check_inbox`.
- Files on a devbox cannot be read from elsewhere. The agent there has to hand them over.
- A handed-over document is a copy, up to 100 MB. Later edits need a new handover. Copies stay in `~\.context-bridge\documents` on the main PC until you delete them.
- The hub does not check that a branch in a handover was really pushed.
- Cloud sessions (Claude project cloud threads, Copilot cloud agent) cannot reach the hub. Sessions running on the PC or a devbox can.

## Develop

`npm install`, then:

| Command | Does |
|---|---|
| `npm run build` | Writes `bridge.mjs` and `connect.ps1`. Commit both, because installs run them without npm. |
| `npm test` | Unit tests |
| `npm run smoke` | Whole bridge on one machine, as a separate process ([more](tests/smoke/README.md)) |
| `npm run test:install` | Both installers, with stand-ins for the tunnel and agents |

[tests/integration](tests/integration/README.md) checks a main PC with real devboxes.
