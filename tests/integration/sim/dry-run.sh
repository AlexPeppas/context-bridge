#!/usr/bin/env bash
# Dry run on Linux with simulated machines. Needs root, pwsh, git, python3 and the real claude and copilot CLIs.
# Each box gets its own network and host name; a small forwarder plays the dev tunnel, so
# 127.0.0.1:8787 inside a box reaches the hub only through it. The real CLIs run, with
# scripted-model.mjs in place of a model.
# Usage: dry-run.sh <bridge program> [one|two|three] [cli|lying]
# APP=1 makes devbox-1 a machine with the Copilot app only: "copilot" is a launcher that fails, and the prompts
# go through the clipboard to the real CLI, which plays the app.
# INSTALLED=1 starts from boxes that already have a normal bridge.
# CONNECT=1 (with INSTALLED=1) lets the real "bridge connect" hold each box's tunnel, as bridge.exe does.
# DROP_AFTER=<seconds> also cuts each of those tunnels once.
# KEEP_FIRST=1 leaves the boxes connected after the first of RUNS=2, as an interrupted run would.
# Its own network, so several dry runs can go at once.
if [ -z "${ITEST_SIM:-}" ]; then exec env ITEST_SIM=1 unshare -n "$0" "$@"; fi
set -euo pipefail
sim=$(cd "$(dirname "$0")" && pwd); kit=$(dirname "$sim")
bridge=$(realpath "$1"); layout=${2:-one}; agents=${3:-cli}
tmp=$(mktemp -d /tmp/itest-sim-XXXX); echo "$tmp"
export CONTEXT_BRIDGE_ITEST_HOME=$tmp/main
git init -q --bare "$tmp/scratch.git"
extra=(); boxes=(devbox-1); first=copilot
if [ "$layout" != one ]; then boxes+=(devbox-2); first=claude; fi
set_boxes=devbox-1=${APP:+copilot-app}; [ -n "${APP:-}" ] || set_boxes+=$first
if [ "$layout" != one ]; then set_boxes+=,devbox-2=copilot; fi
if [ "$layout" = three ]; then extra=(--isolated devbox-3); boxes+=(devbox-3); fi
node "$kit/itest.mjs" setup --boxes "$set_boxes" --repo "$tmp/scratch.git" --bridge "$bridge" "${extra[@]}" >/dev/null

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
cat >"$tmp/bin/devtunnel" <<SHIM
#!/usr/bin/env bash
exec python3 -I "$sim/tunnel.py" connect "$tmp/tunnel.sock"
SHIM
chmod +x "$tmp/bin/devtunnel"
mkdir "$tmp/app"
printf '#!/usr/bin/env bash\necho "Cannot find GitHub Copilot CLI"; exit 1\n' >"$tmp/app/copilot"
cat >"$tmp/app/xclip" <<SHIM
#!/usr/bin/env bash
prompt=\$(cat)
(copilot=$tmp/bin/copilot; "\$copilot" -p "\$prompt" --allow-tool=context-bridge --no-ask-user; echo done >>"\$HOME/app.done") >>"\$HOME/app.log" 2>&1 </dev/null &
SHIM
chmod +x "$tmp"/app/*
# The programs a box sees.
path_of() { if [ -n "${APP:-}" ] && [ "$1" = devbox-1 ]; then echo "$tmp/app:$tmp/bin:$PATH"; else echo "$tmp/bin:$PATH"; fi; }
# Everything about a box that the test must leave unchanged.
state() (
  cd "$tmp/$1/home"
  for f in .context-bridge/* .claude/settings.json .claude/settings.json.before-context-bridge .codex/config.toml .copilot/hooks/* .copilot/mcp-config.json.before-context-bridge; do [ "$f" = .context-bridge/connect.id ] || [ ! -f "$f" ] || sha256sum "$f"; done
  for f in .claude.json .copilot/mcp-config.json; do
    node -e 'let s = {}; try { s = JSON.parse(fs.readFileSync(process.argv[1])).mcpServers ?? {}; } catch {} console.log(process.argv[1], JSON.stringify(s))' "$f"
  done
)
machines=(main-pc "${boxes[@]}")
for b in "${machines[@]}"; do
  mkdir -p "$tmp/$b/home/.claude" "$tmp/$b/home/.codex"
  [ -z "${APP:-}" ] || mkdir -p "$tmp/$b/home/.copilot"
  echo '{"theme":"dark"}' >"$tmp/$b/home/.claude/settings.json"; echo 'model = "x"' >"$tmp/$b/home/.codex/config.toml"
done
run_bridge() { if [[ $bridge = *.mjs ]]; then node "$bridge" "$@"; else "$bridge" "$@"; fi; }
if [ -n "${INSTALLED:-}" ]; then
  # The main PC keeps its bridge in the usual place, as install.ps1 leaves it.
  export CONTEXT_BRIDGE_HOME=$tmp/main-pc/home/.context-bridge
  run_bridge init >/dev/null
  for b in "${boxes[@]}"; do run_bridge add-machine "$b" >/dev/null; done
  for b in "${machines[@]}"; do
    HOME=$tmp/$b/home PATH=$(path_of "$b") pwsh -NoProfile -File "$CONTEXT_BRIDGE_HOME/setup/$b.ps1" >"$tmp/$b.install.log" 2>&1
    [ "$b" = main-pc ] || echo '{"tunnel":"t","port":8787}' >"$tmp/$b/home/.context-bridge/devbox.json"
  done
  unset CONTEXT_BRIDGE_HOME
fi
for b in "${machines[@]}"; do state "$b" >"$tmp/$b.before"; done

python3 -I "$sim/tunnel.py" host "$tmp/tunnel.sock" & tunnel=$!
trap 'kill $tunnel 2>/dev/null || true' EXIT
sleep 1
for run in $(seq "${RUNS:-1}"); do
pids=(); keep=; if [ -n "${KEEP_FIRST:-}" ] && [ "$run" = 1 ]; then keep=-Keep; fi
for b in "${boxes[@]}"; do
  if [ "$b" = "${ABSENT:-}" ]; then continue; fi
  unshare -n -u bash -c '
    hostname "'$b'-pc"
    export HOME="'$tmp/$b'/home" PATH="'$(path_of "$b")'"
    if [ -n "${CONNECT:-}" ]; then "'$bridge'" connect & else devtunnel connect & fi; t=$!
    if [ -n "${DROP_AFTER:-}" ]; then (sleep "$DROP_AFTER"; echo "cutting the tunnel"; pkill -P $t) & fi
    cd "$HOME"; rm -f app.done
    # The person at the Copilot app: presses Enter once it is open, and again each time it has finished.
    person() { [ "$(command -v copilot)" = "'$tmp'/app/copilot" ] || return 0; echo; for n in 1 2; do for i in $(seq 120); do [ "$(cat app.done 2>/dev/null | wc -l)" -ge $n ] && break; sleep 1; done; echo; done; }
    person 2>/dev/null | pwsh -NoProfile -File "'$tmp'/main/copy-to-devboxes/itest-'$b'.ps1" '$keep'
    if [ -n "${CONNECT:-}" ]; then kill -0 $t && echo "bridge connect is still running"; fi; pkill -P $t; kill $t' >"$tmp/$b.log" 2>&1 &
  pids+=($!)
done
status=0; HOME=$tmp/main-pc/home PATH=$tmp/bin:$PATH node "$kit/itest.mjs" run --simulated --timeout "${TIMEOUT:-5}" || status=$?
[ ${#pids[@]} = 0 ] || wait "${pids[@]}" || true  # each box puts itself back before it exits
done
for b in "${machines[@]}"; do
  if [ "$b" = "${ABSENT:-}" ]; then continue; fi
  state "$b" >"$tmp/$b.after"
  rm -rf "$tmp/$b/home/.cache/copilot"  # the CLI unpacks 380 MB per box
  if diff "$tmp/$b.before" "$tmp/$b.after"; then echo "$b was put back as it was"; else echo "$b WAS NOT PUT BACK"; status=1; fi
done
exit $status
