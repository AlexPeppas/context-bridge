# Integration test: main PC and real devboxes

Checks that context really moves between your main PC and your devboxes over a dev tunnel, and that the agents there really call the MCP tools. It uses a separate test hub with made-up files, so your own bridge setup and private files are not involved.

**So far this has only run on Linux with simulated machines and a scripted model. The run on your devboxes is the first real one.**

## Before you start

- Main PC: Windows, Node.js 22.13 or later, `devtunnel` signed in, sleep turned off, and context bridge 0.3.1 or later unzipped next to this folder.
- Two devboxes: `devtunnel` signed in to the same account, `git`, and one signed-in agent each: Claude Code on one, Copilot CLI on the other. A third box is optional.
- A private scratch Git repository that both devboxes can push to. Without it, the Git checks are skipped.

## Set up once, on the main PC

```powershell
node itest.mjs setup --boxes devbox-1=claude,devbox-2=copilot --repo <scratch repo URL>
```

It prints the path of one script per devbox. Copy each script to its box. With a third box, add `--isolated devbox-3`; without one, the last box also plays the isolated machine, using a second token.

Create the tunnel, if you have not yet:

```powershell
devtunnel create context-bridge
devtunnel port create context-bridge -p 8787 --protocol http
```

## Run

1. Main PC. Stop your normal hub first if it is running.
   ```powershell
   node itest.mjs run
   ```
2. Main PC, second window: `devtunnel host context-bridge`
3. Each devbox, first window: `devtunnel connect context-bridge`
4. Each devbox, second window:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\itest-devbox-1.ps1
   ```

Start the devboxes in any order, within about 20 minutes of each other. They wait for one another. The verdict appears on the main PC, which also writes `report.md` and `report.json`. Exit code 0 is passed, 2 is passed with skipped checks, 1 is failed.

To run again, repeat step 1 and step 4. The same scripts work, and every run uses new random values.

## What it proves, and how

Every run puts fresh random values in files on the main PC. A machine can only know such a value by getting it through the bridge. The verdict comes from the hub's log and stored items, compared with SHA-256 hashes from the receiving box. What an agent says is never evidence.

| Area | Checks |
|---|---|
| Machines | Different computers, none of them the main PC, connected through `devtunnel` |
| Files | A devbox reads its text and binary files unchanged, and is refused another box's files, a path that climbs out, and a secret file |
| Devbox to devbox | Finding, message, broadcast and a 300 KB document, in both directions |
| Private question | The answer is held until approved, and cannot be sent around the approval. The test types the approval itself |
| Git | One box pushes a branch and points to it; the other fetches that commit and reads the same content |
| Isolated box | Gets the reply to its own message and nothing else, but can still publish |
| Agents | Claude and Copilot each read a code from the main PC, publish it, and hand over a note. The other agent collects both codes and reports them. The scripts never touch those files or use the agents' names |

The agents may use only the bridge's tools. Each makes two short runs per test, which count against your Claude and Copilot usage.

## What it changes on a devbox

It runs the bridge's own setup script, which registers the server with Claude Code and Copilot CLI and adds hooks to Claude's `settings.json`. At the end it removes the registration and restores that file. `-Keep` leaves everything in place.

If the box is already connected to your normal bridge, the script stops. `-ReplaceBridge` lets it continue, and you then run the normal setup script again afterwards.

Test branches named `itest/...` stay in the scratch repository.

## If something goes wrong

- **"No answer yet" on a devbox:** `run`, `devtunnel host` and `devtunnel connect` must all be running. If `connect` reports a local port other than 8787, something else on that box is using 8787.
- **"The hub does not know this token":** your normal hub is answering, or `setup` ran again after you copied the script.
- **Only the agent checks fail:** the agent's own output is on the devbox screen. Check that it is signed in. If `HTTP_PROXY` is set there, also set `NO_PROXY=127.0.0.1,localhost`.
- **Start over:** `node itest.mjs setup --force ...`, then copy the scripts again. Everything is in `~\.context-bridge-itest`, which you can delete when you are finished.

`sim/dry-run.sh` is the Linux dry run.
