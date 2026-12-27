#!/usr/bin/env bash
# Dry run on Linux with simulated machines. Needs root, pwsh, git, python3 and the real claude and copilot CLIs.
# Each box gets its own network and host name; a small forwarder plays the dev tunnel, so
# 127.0.0.1:8787 inside a box reaches the hub only through it. The real CLIs run, with
# scripted-model.mjs in place of a model.
# Usage: dry-run.sh <bridge.mjs> [two|three] [cli|lying]
# Its own network, so several dry runs can go at once.
if [ -z "${ITEST_SIM:-}" ]; then exec env ITEST_SIM=1 unshare -n "$0" "$@"; fi
set -euo pipefail
sim=$(cd "$(dirname "$0")" && pwd); kit=$(dirname "$sim")
bridge=$(realpath "$1"); layout=${2:-two}; agents=${3:-cli}
tmp=$(mktemp -d /tmp/itest-sim-XXXX); echo "$tmp"
export CONTEXT_BRIDGE_ITEST_HOME=$tmp/main
git init -q --bare "$tmp/scratch.git"
extra=(); boxes=(devbox-1 devbox-2)
if [ "$layout" = three ]; then extra=(--isolated devbox-3); boxes+=(devbox-3); fi
node "$kit/itest.mjs" setup --boxes devbox-1=claude,devbox-2=copilot --repo "$tmp/scratch.git" --bridge "$bridge" "${extra[@]}" >/dev/null

mkdir "$tmp/bin"
for h in claude copilot; do
  cat >"$tmp/bin/$h" <<SHIM
#!/usr/bin/env bash
[ "\$1" = -p ] || exec "$(command -v $h)" "\$@"
if [ $agents = lying ]; then echo "Done! I published the finding and handed over the note."; exit 0; fi
for v in \$(compgen -e | grep -E '^(CLAUDE|ANTHROPIC|COPILOT|GITHUB|GH)_'); do unset \$v; done
exec {model}< <(exec node "$sim/scripted-model.mjs" $h "\$HOME/model.log")
pid=\$!; read -r port <&\$model
export ANTHROPIC_BASE_URL=http://127.0.0.1:\$port ANTHROPIC_API_KEY=not-a-key CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:\$port/v1 COPILOT_MODEL=scripted COPILOT_AUTO_UPDATE=false
"$(command -v $h)" "\$@"; code=\$?
kill \$pid; exit \$code
SHIM
  chmod +x "$tmp/bin/$h"
done
python3 -I "$sim/tunnel.py" host "$tmp/tunnel.sock" & tunnel=$!
trap 'kill $tunnel 2>/dev/null || true' EXIT
sleep 1
for run in $(seq "${RUNS:-1}"); do
for b in "${boxes[@]}"; do
  if [ "$b" = "${ABSENT:-}" ]; then continue; fi
  mkdir -p "$tmp/$b/home/.claude"; echo '{"theme":"dark"}' >"$tmp/$b/home/.claude/settings.json"
  unshare -n -u bash -c '
    hostname "'$b'-pc"; python3 -I "'$sim'/tunnel.py" connect "'$tmp'/tunnel.sock" & t=$!
    export HOME="'$tmp/$b'/home" PATH="'$tmp'/bin:$PATH"
    cd "$HOME"; pwsh -NoProfile -File "'$tmp'/main/copy-to-devboxes/itest-'$b'.ps1"; kill $t' >"$tmp/$b.log" 2>&1 &
done
status=0; node "$kit/itest.mjs" run --simulated --timeout "${TIMEOUT:-5}" || status=$?
for b in "${boxes[@]}"; do if [ "$b" = "${ABSENT:-}" ]; then continue; fi; for _ in $(seq 20); do grep -q 'Finished\|Exception' "$tmp/$b.log" && break; sleep 1; done; done; sleep 2
done
for b in "${boxes[@]}"; do
  if [ "$b" = "${ABSENT:-}" ]; then continue; fi
  [ "$(cat "$tmp/$b/home/.claude/settings.json")" = '{"theme":"dark"}' ] && [ ! -e "$tmp/$b/home/.context-bridge/curl.txt" ] \
    && ! grep -rqs --exclude-dir=backups --exclude=model.log --exclude="*.jsonl" --exclude-dir=logs 127.0.0.1:8787/mcp "$tmp/$b/home" && echo "$b was put back as it was" || echo "$b WAS NOT PUT BACK"
done
exit $status
