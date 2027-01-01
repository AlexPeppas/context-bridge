# Context bridge (P0 prototype)

One hub on your main PC. Agents on your devboxes, in Claude Code, Copilot CLI, Codex or any harness that supports HTTP MCP servers, use it to read permitted files, hand documents to each other, and broadcast findings.

It does not replace Git. Code and experiment results travel as pushed branches; the bridge carries the documents around them and can point to a branch.

```
main PC:  hub on 127.0.0.1:8787  <-- devtunnel host
devbox:   devtunnel connect  -->  127.0.0.1:8787  <-- Claude / Copilot
```

The tunnel stays private to your account, and each machine also has its own token.

## Install

Clone this repository on the main PC and run one command. It gets a single program, built from this source by GitHub. Copy that program to each devbox and open it there. [INSTALL.md](INSTALL.md) has the details, and is written so that an agent can follow it.

```powershell
# Main PC
powershell -ExecutionPolicy Bypass -File .\install.ps1 main
```

On the devbox, open `bridge.exe` (copied from `~\.context-bridge\bin` on the main PC) and sign in to Dev Tunnels with GitHub. It finds the main PC and shows a code. Type `approve <code> devbox-1` in the hub window on the main PC, and the devbox is ready.

This connects Claude Code, Copilot CLI and Codex, whichever are on that machine. The repository and the program hold no tokens: a devbox gets its own token through the private tunnel, once you approve it. If a devbox blocks the program, [scripts with an invite](INSTALL.md#devbox-without-the-program) do the same.

## Try it

1. On devbox-1: "Use the context bridge to read the test file on my main PC, add a note to it, and broadcast a finding about it."
2. On devbox-2, in a different harness if you can: "Anything new from my other machines?"

`.\bridge log` on the main PC shows every read, note and message, including refused ones.

To hand something over, on devbox-1: "Push this branch, then hand over plan.docx and a short handover note to devbox-2, pointing at the branch." On devbox-2: "Pick up the handover from devbox-1 and save its documents here."

## Update

On the main PC, run `git pull` and `install.ps1 main`. It replaces the program and restarts the hub. Machines, shares and findings are kept, also when coming from the JavaScript version (0.4.5 or earlier). On a devbox, open the new `bridge.exe` (or run `git pull` and `install.ps1 devbox` if it was set up with the scripts), then restart open agent sessions.

## See every inbox

On the main PC, while the hub window is open:

```powershell
.\bridge ui
```

This opens a page in your browser that looks like a messaging app. Each machine is a contact, with its unread count and whether it is connected, and its conversation shows what it received and sent, and who has read it. It has a dark and a cream theme. Give a machine a display name with `.\bridge rename devbox-1 "Perf experiments"`; agents keep using `devbox-1`.

The page only shows things. Looking never marks anything read, and it cannot send or approve: a waiting private answer is only counted there. It listens on the port after the hub's (8788), on this PC only, and the tunnel does not carry it. The link holds a key that changes each time the hub starts, so run `.\bridge ui` again after a restart. If the port is taken, the hub runs without the page and says so.

"Connected" needs the devbox program. A devbox set up with the scripts shows when it last called instead. An item counts as read once any agent on that machine has fetched it with `check_inbox`.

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
.\bridge log --json --after 0 --limit 1000
```

This prints one JSON object per line, oldest first. It works while the hub is running:

```json
{"id":7,"at":"2026-12-27T17:40:00.000Z","machine":"devbox-1","agent":"claude","action":"hand_over","detail":"Treatment B -> devbox-2","item":12,"allowed":true,"error":null,"client":"..."}
```

- `action` is the tool name, or `upload`, `download`, `notice` (a hook told a session about new items), `recent` (it listed recent findings at the start of a session), `hint` (it pointed to findings that match the work), `approve`, `deny`, `pair` (a devbox asked to join; `machine` is null), `join` (a devbox got its token), or `connect` (an unknown token was refused; `machine` is null).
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

Needs [Rust](https://rustup.rs). The three test kits are separate scripts that also need Node.js 22.13 or later.

| Command | Does |
|---|---|
| `cargo build --release` | Builds the program, `target/release/bridge` |
| `cargo test` | Unit tests |
| `node tests/smoke/smoke.mjs` | Whole bridge on one machine, as a separate process ([more](tests/smoke/README.md)) |
| `node tests/setup/setup.mjs` | The program on a new devbox, with stand-ins for the tunnel and the agents |
| `node tests/install/install.mjs` | Both installers, with stand-ins for GitHub, the tunnel and the agents |

After every push to `main` that passes the tests, GitHub Actions puts the programs for Windows and Linux (x64) on the `bin` branch, where `install.ps1` fetches them. It compares version numbers, so raise `version` in `Cargo.toml` with every change to the program.

On Linux and macOS the program works, but the installer is only tested for Windows main PCs. There, build it, then use `bridge init`, `bridge hub`, `bridge set-tunnel` and `devtunnel host` by hand.

The last JavaScript version (0.4.5) is the branch `javascript`. It uses the same data folder, so you can go back to it.

[tests/integration](tests/integration/README.md) checks a main PC with real devboxes.
