# Install

For people and for agents. Every command runs in PowerShell from the root of this repository, and every install command is safe to run again.

## Rules for agents

- Run the command for the machine you are on. If you do not know whether it is the main PC or a devbox, ask.
- Exit code 0 with a line starting `READY` means it worked. Exit code 3 means a person has to act: show them the text after `ACTION NEEDED`, wait, then run the same command again. Any other code is a failure: show the output.
- Do not print, commit or send on anything from `~\.context-bridge`. It holds tokens.
- Do not give the tunnel anonymous access.
- Do not decide by yourself which folders to share or which machines to invite. Ask.

**Steps only a person can do**

- Sign in to Dev Tunnels: `devtunnel user login -g` opens a browser for the GitHub sign-in. Use the same account on every machine.
- Sign in to GitHub on each machine that clones this repository, if it is private.
- Type `approve` or `deny` in the hub window for private questions.
- Restart agent sessions that were open during the install.

## Main PC

Needs Windows on x64 (or Arm, which runs x64 programs), and Git. The installer fetches the bridge program from the `bin` branch of this repository with the same GitHub sign-in as the clone, and adds the `devtunnel` command with winget if it is missing.

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 main
```

It creates the bridge in `~\.context-bridge`, makes a private dev tunnel, opens the hub and tunnel in their own windows, and connects the agents on this PC. Keep both windows open.

Then connect each devbox as described below, and share a folder with it. Start with a test folder:

```powershell
.\bridge share notes "$HOME\bridge-test" --machines devbox-1
```

## Devbox

Needs Claude Code, Copilot CLI or Codex already installed, and a clone of this repository. Nothing here runs or needs the bridge program. Make the invite on the main PC with `.\bridge invite devbox-1`, which prints text to paste to an agent on the devbox. Add `--isolated` for an experiment that must not receive findings from other machines.

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 devbox -Invite <invite>
```

It connects to the main PC through the tunnel, trades the invite for this devbox's own token, and connects the agents it finds here. The main PC must be awake with its two windows open. If you install another agent later, run `install.ps1 devbox` again without an invite.

### Devbox with the program

**Do not use this yet.** Microsoft Defender quarantined `bridge.exe` on a managed devbox (2027-01-01), and that is not resolved. If security software blocks the program, leave it blocked: do not allow it, add an exclusion or try to get around it. The way forward is a review by your security team or Microsoft.

It needs no clone, no GitHub access and no invite.

1. Copy `~\.context-bridge\bin\bridge.exe` from the main PC to the devbox, for example with copy and paste through the Windows App. The same file works for every devbox.
2. Open it on the devbox, and sign in to Dev Tunnels in the browser with the same GitHub account as on the main PC. If the devbox is signed in already, this step is skipped when that account can see the main PC.
3. It shows a four-letter code. In the hub window on the main PC, type `approve <code> devbox-1`. Without a name, the devbox gets its computer's name. Add `isolated` for an experiment that must not receive findings from other machines.

The program downloads Microsoft's `devtunnel` command if it is missing and checks its signature, finds the main PC through your account, connects the agents it finds, and keeps the connection open in a small window, also after a reboot. `machines` in the hub window shows which devboxes are connected.

Open the program again after installing another agent, or to update it with a newer copy from the main PC. It keeps its access.

If an agent runs it, start it without waiting for it to end: show the person the sign-in and the code. It waits 10 minutes for the approval.

## Notices in the Copilot app

GitHub documents personal hooks in `~\.copilot\hooks` only for the Copilot CLI. For the Copilot app it documents repository hooks and hooks from plugins, so this repository is also a plugin marketplace. A person adds the plugin once on each machine that uses the app, after `install.ps1` has finished there:

1. In the app, open **Customize** and select the marketplace settings control next to the marketplace dropdown. Add `AlexPeppas/context-bridge`. The account signed in to the app needs access to this repository.
2. Find `context-bridge` in **Customize** and select **Install**.
3. Start a new session.

The plugin holds only the hook commands. They read this machine's token from `~\.context-bridge\curl.txt` and call port 8787, so it does not work with another port. It is safe next to the CLI's hooks: each session is told about an item once. Company policy can block plugins or hooks. If it does, ask your administrator; the bridge's tools work without the notices.

## What gets changed

- **Claude Code:** a user-level MCP server named `context-bridge`, and four hooks in `settings.json` that announce new items and point to findings from other machines that match the work. The previous file is kept as `settings.json.before-context-bridge`. The hooks send the hub each hook event, including tool output; the hub compares the prompt, web searches and errors from failed commands with the findings it holds, in memory only. It stores neither prompts nor tool output, and logs only which finding it pointed to.
- **Copilot (app and CLI):** an MCP server named `context-bridge` in `~\.copilot\mcp-config.json`. The previous file is kept as `mcp-config.json.before-context-bridge`. And the same notices and hints as `hooks\context-bridge.json` in `~\.copilot`. They need version 1.0.65 or later, preferably 1.0.111. The hooks send the hub the same kind of data as those for Claude Code.
- **Codex:** a `[mcp_servers.context-bridge]` section in `config.toml`.
- **`~\.context-bridge`:** settings and this machine's token. On the main PC it also holds the bridge program, findings, documents and log.
- **A devbox that ran the program** also has a shortcut named `Context bridge` in its Startup folder. Delete it to stop the automatic connection.

The token is stored in plain text in each of those places. `.\bridge remove-machine <name>` on the main PC revokes it at once.

## Check it

On the main PC, `.\bridge status` lists the machines and `.\bridge log` shows their calls. Ask the devbox's agent: "Use the context bridge to list the files my main PC shares with you."

## Replace a token

If a token was shown to someone, replace it. Machines, shares, findings and documents stay.

- **Main PC:** `powershell -ExecutionPolicy Bypass -File .\install.ps1 main -NewToken`
- **Devbox:** on the main PC, revoke it with `remove-machine <name>`, make a new `invite`, and add it to its shares again. Then run the command from the invite on the devbox.

The old token stops working at once. Restart the agent sessions that were open on that machine.

## Change the Dev Tunnels account

A tunnel belongs to the account that made it. To move from a Microsoft to a GitHub sign-in, start on the main PC: run `devtunnel user login -g`, then `install.ps1 main`, which makes a new tunnel if the account cannot use the old one. Then sign in to that account on each devbox too, and run `install.ps1 devbox` with a new invite, which carries the new tunnel. Devboxes keep their names, shares and access.

## After a reboot

A devbox that ran the program connects by itself. On the main PC, and on a devbox set up with the scripts, run `powershell -ExecutionPolicy Bypass -File .\start.ps1` there. Dev tunnels expire after at most 30 days without use; `install.ps1 main` makes the tunnel again under the same name.

## If something goes wrong

- **The main PC did not answer:** check that it is awake, that the hub and tunnel windows are open, and that both machines use the same Dev Tunnels account.
- **Calls go to a company proxy:** if `HTTP_PROXY` is set, also set `NO_PROXY` to include `127.0.0.1,localhost`.
- **The PC blocks the bridge program:** it is not signed, so a company policy such as App Control, AppLocker or an antivirus rule may stop it. Ask whether it can be allowed. Do not try to get around the policy. The last JavaScript version runs on Node.js instead: `git fetch` and `git checkout javascript`, then follow its INSTALL.md. Both versions use the same data.
- **Port 8787 is taken:** on the main PC, install with `-Port <other>` the first time. Invites carry the port.

## Other systems or harnesses

`.\bridge add-machine <name> --json` prints a token directly. Any MCP client that supports HTTP servers can then use `http://127.0.0.1:8787/mcp` with the header `Authorization: Bearer <token>`, once `devtunnel connect <tunnel>` is running there.
