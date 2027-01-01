# Test: a message into an open Copilot session

Checks one thing: can a message appear in a Copilot app chat that is already open, without anyone typing it there? It is a test on its own branch, not part of the bridge. It doesn't contact the hub or the main PC: a timer on the devbox sends the message, in place of the bridge.

[extension.mjs](extension.mjs) is a small Copilot extension. Copilot runs it beside every session, and it stays silent until you write `hello test` at the start of a message. 25 seconds later it sends "hello from main-pc" into that chat only, at most 5 times.

If a company protection message appears at any step, stop there and don't allow or bypass it.

## Install (PowerShell on the devbox)

```powershell
git clone --depth 1 --branch test-copilot-push https://github.com/AlexPeppas/context-bridge "$env:TEMP\hello-test"
New-Item -ItemType Directory -Force "$HOME\.copilot\extensions\hello-from-main-pc" | Out-Null
Copy-Item "$env:TEMP\hello-test\tests\copilot-push\extension.mjs" "$HOME\.copilot\extensions\hello-from-main-pc\"
```

Close the Copilot app fully, open it again, and start a **new** chat.

## Run

1. **Idle.** Send `hello test. Just reply OK.` After the OK, type a few words and leave them unsent. Within 25 seconds the hello should appear and get an answer, and your unsent words should still be there.
2. **Busy.** Send `hello test. Run Start-Sleep 20 in the terminal three times, one after another, then say DONE.` Approve the command if asked. The hello should wait until DONE, then appear.

The hello says when it was sent and whether Copilot was IDLE or BUSY at that moment. If nothing appears after a minute, the app did not load the extension or did not let it send. That is a result too.

## Remove

```powershell
Remove-Item -Recurse -Force "$HOME\.copilot\extensions\hello-from-main-pc", "$env:TEMP\hello-test"
```

Then restart the app. A chat that is already open can keep the extension until then.

## What was checked

With the real Copilot CLI 1.0.129 and a scripted model: idle, busy, half-typed text kept, and a second open session left alone (Linux); the busy case and the install and remove commands (Windows, in `.github/workflows/copilot-push.yml`). The CLI loads extensions only with `--experimental`. The Copilot app itself was not available to test.
