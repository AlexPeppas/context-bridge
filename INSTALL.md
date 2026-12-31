# Install

For people and for agents. Every command runs in PowerShell from the root of this repository, and every install command is safe to run again.

## Rules for agents

- Run the command for the machine you are on. If you do not know whether it is the main PC or a devbox, ask.
- Exit code 0 with a line starting `READY` means it worked. Exit code 3 means a person has to act: show them the text after `ACTION NEEDED`, wait, then run the same command again. Any other code is a failure: show the output.
- Do not print, commit or send on anything from `~\.context-bridge`. It holds tokens.
- Do not give the tunnel anonymous access.
- Do not decide by yourself which folders to share or which machines to invite. Ask.

**Steps only a person can do**

- Sign in to Dev Tunnels: `devtunnel user login` opens a browser. Use the same account on every machine.
- Sign in to GitHub on each machine that clones this repository, if it is private.
- Type `approve` or `deny` in the hub window for private questions.
- Restart agent sessions that were open during the install.

## Main PC

Needs Node.js 22.13 or later. The installer adds the `devtunnel` command with winget if it is missing.

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 main
```

It creates the bridge in `~\.context-bridge`, makes a private dev tunnel, opens the hub and tunnel in their own windows, and connects the agents on this PC. Keep both windows open.

Then, for each devbox:

```powershell
node bridge.mjs invite devbox-1
node bridge.mjs share notes "$HOME\bridge-test" --machines devbox-1
```

`invite` prints text to paste to an agent on that devbox. Start by sharing a test folder. Add `--isolated` to `invite` for an experiment that must not receive findings from other machines.

## Devbox

Needs Claude Code, Copilot CLI or Codex already installed. Node.js is not needed.

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 devbox -Invite <invite>
```

It connects to the main PC through the tunnel, trades the invite for this devbox's own token, and connects the agents it finds here. The main PC must be awake with its two windows open. If you install another agent later, run `install.ps1 devbox` again without an invite.

## What gets changed

- **Claude Code:** a user-level MCP server named `context-bridge`, and four hooks in `settings.json` that announce new items and point to findings from other machines that match the work. The previous file is kept as `settings.json.before-context-bridge`. The hooks send the hub each hook event, including tool output; the hub compares the prompt, web searches and errors from failed commands with the findings it holds, in memory only. It stores neither prompts nor tool output, and logs only which finding it pointed to.
- **Copilot CLI:** a user-level MCP server named `context-bridge`, and the same notices and hints as `hooks\context-bridge.json` in `~\.copilot`. They need version 1.0.65 or later, preferably 1.0.111. The hooks send the hub the same kind of data as those for Claude Code.
- **Codex:** a `[mcp_servers.context-bridge]` section in `config.toml`.
- **`~\.context-bridge`:** settings and this machine's token. On the main PC it also holds the findings, documents and log.

The token is stored in plain text in each of those places. `node bridge.mjs remove-machine <name>` on the main PC revokes it at once.

## Check it

On the main PC, `node bridge.mjs status` lists the machines and `node bridge.mjs log` shows their calls. Ask the devbox's agent: "Use the context bridge to list the files my main PC shares with you."

## Replace a token

If a token was shown to someone, replace it. Machines, shares, findings and documents stay.

- **Main PC:** `powershell -ExecutionPolicy Bypass -File .\install.ps1 main -NewToken`
- **Devbox:** on the main PC, revoke it with `remove-machine <name>`, make a new `invite`, and add it to its shares again. Then run the command from the invite on the devbox.

The old token stops working at once. Restart the agent sessions that were open on that machine.

## After a reboot

Run `powershell -ExecutionPolicy Bypass -File .\start.ps1` on that machine. Dev tunnels expire after at most 30 days without use; `install.ps1 main` makes the tunnel again under the same name.

## If something goes wrong

- **The main PC did not answer:** check that it is awake, that the hub and tunnel windows are open, and that both machines use the same Dev Tunnels account.
- **Calls go to a company proxy:** if `HTTP_PROXY` is set, also set `NO_PROXY` to include `127.0.0.1,localhost`.
- **Port 8787 is taken:** on the main PC, install with `-Port <other>` the first time. Invites carry the port.

## Other systems or harnesses

`node bridge.mjs add-machine <name> --json` prints a token directly. Any MCP client that supports HTTP servers can then use `http://127.0.0.1:8787/mcp` with the header `Authorization: Bearer <token>`, once `devtunnel connect <tunnel>` is running there.
