# Integration test: main PC and real devboxes

Checks that context really moves between your main PC and your devboxes over a dev tunnel, in every direction, and that the agents on both ends really call the MCP tools. One devbox is enough. With more, it also checks devbox to devbox. It uses a separate test hub with made-up files, so your own bridge setup and private files are not involved.

**So far this has only run on Linux with simulated machines and a scripted model. The run on your devboxes is the first real one.**

## Before you start

- Install the bridge on the main PC and on each devbox as described in [INSTALL.md](../../INSTALL.md). That also sets up the tunnel.
- One signed-in agent on each machine, the main PC included: Claude Code, Copilot CLI, or on a devbox the Copilot app. Codex is not covered by the agent checks.
- For the Git checks: `git` on every machine, and a private scratch repository that all of them can push to. Without `--repo`, those checks are skipped.
- Node.js 22.13 or later on the main PC, for this test kit.
- Sleep turned off on the main PC.

## Set up once, on the main PC

From this folder:

```powershell
node itest.mjs setup --boxes devbox-1=claude --main claude --repo <scratch repo URL>
```

`--boxes` names each devbox and its agent: `claude`, `copilot` (the command line program) or `copilot-app`. With `copilot-app`, the script asks you to paste two prompts into the app and to press Enter when it has finished. `copilot` also works as a command on some machines that only have the app, so if `copilot --version` prints no version, use `copilot-app`. For two, use `--boxes devbox-1=claude,devbox-2=copilot`. `--main` is the agent on the main PC, `claude` if you leave it out; it cannot be `copilot-app`.

It prints the path of one script per devbox. Copy each script to its box. The isolated machine is a second token on the last box; to use a separate devbox for it, add `--isolated devbox-3`.

To add a box later, run `setup` again with `--force` and copy the new scripts.

## Run

1. Main PC: close open agent sessions and the hub window, and leave the tunnel window open. The test hub takes the hub's place on the same port.
2. Main PC, from this folder:
   ```powershell
   node itest.mjs run
   ```
   This also runs the main PC's own side of the test, with its agent.
3. Each devbox: close open agent sessions, then run its script:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\itest-devbox-1.ps1
   ```
4. When it prints "Done", run `start.ps1` from the repository root on the main PC to bring your normal hub back.

Start the devboxes in any order, within about 20 minutes of each other. The machines wait for one another. The verdict appears on the main PC, which also writes `report.md` and `report.json`. Exit code 0 is passed, 2 is passed with skipped checks, 1 is failed.

To run again, repeat steps 2 and 3. The same scripts work, and every run uses new random values.

## What it proves, and how

Every run puts fresh random values in files on the main PC. A machine can only know such a value by getting it through the bridge. The verdict comes from the hub's log and stored items, compared with SHA-256 hashes from the receiving box. What an agent says is never evidence.

| Area | Checks |
|---|---|
| Machines | The main PC and each devbox are different computers, connected through `devtunnel` |
| Files | Each machine reads its text and binary files unchanged, and is refused a path that climbs out and a secret file. A devbox is also refused another machine's files |
| Main PC to devbox, devbox to main PC, devbox to devbox | Finding, message, broadcast and a 300 KB document |
| Git | One machine pushes a branch and points to it; the others fetch that commit and read the same content |
| Private question | The answer is held until approved, and cannot be sent around the approval. The test types the approval itself |
| Isolated box | Gets the reply to its own message and nothing else, also not by search or through hooks, but can still publish |
| Agents | Each agent reads a code from the main PC and publishes it, and hands over a second code that exists only on its own machine. The agent at the other end collects both and sends them back. The scripts never use the agents' names, so these calls can only be the agents' own |

The agents may use only the bridge's tools. Each makes two short runs per test, which count against your Claude or Copilot usage.

## What it changes on each machine

It runs the bridge's own setup script with a token for the test hub. That replaces the bridge's registration in Claude Code, Copilot and Codex, the hooks of Claude and Copilot, and `~\.context-bridge\curl.txt`. At the end it puts everything back, including your normal bridge and its token, so a devbox does not have to join again. Wait for "Finished" on a devbox and "Done" on the main PC before closing the window. If a run was interrupted, the next run puts things back first. `-Keep` skips putting things back.

Test branches named `itest/...` stay in the scratch repository.

## If something goes wrong

- **"No answer yet" on a devbox:** the test hub must be running, and the tunnel on both machines. On a devbox, `start.ps1` starts the tunnel, and its window can stay open during the test. On the main PC, `start.ps1` also starts your normal hub, so close that window again.
- **"The hub does not know this token":** your normal hub is answering, or `setup` ran again after you copied the script.
- **"Your normal bridge was not fully reconnected":** run `install.ps1 main` again on the main PC. On a devbox, run `install.ps1 devbox` again. It needs no invite.
- **Only the agent checks fail:** the agent's own output is on the devbox screen, and for the main PC in `main-pc.log` next to the report. Check that it is signed in. If `HTTP_PROXY` is set there, also set `NO_PROXY=127.0.0.1,localhost`.
- **Only "told about a new item without asking" fails for `copilot-app`:** the app gets its notices from a plugin. See "Notices in the Copilot app" in [INSTALL.md](../../INSTALL.md). The bridge's tools work without it.
- **Start over:** `node itest.mjs setup --force ...`, then copy the scripts again. Everything is in `~\.context-bridge-itest`, which you can delete when you are finished.

`sim/dry-run.sh` is the Linux dry run. Its first lines list what it needs.
