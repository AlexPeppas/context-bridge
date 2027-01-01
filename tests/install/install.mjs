#!/usr/bin/env node
// Runs the real installers for a main PC and a devbox on one machine, in throwaway home folders.
// `devtunnel`, `claude`, `copilot` and `codex` are stand-ins that record how they were called: both "machines"
// share 127.0.0.1, so no tunnel is needed. Uses Windows PowerShell on Windows and pwsh elsewhere.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const isWindows = process.platform === 'win32';
const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge install ')));
const bin = path.join(tmp, 'bin');
const calls = path.join(tmp, 'calls.txt');
const signedIn = path.join(tmp, 'signed-in');
const failing = path.join(tmp, 'failing');
fs.mkdirSync(bin);

// A stand-in for GitHub: the scripts on main, and the program on the "bin" branch, where CI puts it.
const program = isWindows ? 'bridge.exe' : 'bridge';
const asset = { win32: 'bridge-windows-x64.exe', darwin: 'bridge-macos-arm64' }[process.platform] ?? 'bridge-linux-x64';
const built = process.argv[2] ?? path.join(repo, 'target', 'release', program);
const origin = path.join(tmp, 'origin');
// The space in the path is deliberate.
const app = path.join(tmp, 'context bridge');
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: tmp, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
function commit(files) {
  for (const [name, from] of files) fs.copyFileSync(from, path.join(origin, name));
  git('-C', origin, 'add', '--all');
  git('-C', origin, 'commit', '--quiet', '-m', 'test');
}
git('init', '--quiet', '-b', 'main', origin);
commit(['.gitattributes', 'Cargo.toml', 'install.ps1', 'start.ps1', 'connect.ps1'].map((f) => [f, path.join(repo, f)]));
git('clone', '--quiet', origin, app);
git('-C', origin, 'checkout', '--quiet', '--orphan', 'bin');
git('-C', origin, 'rm', '--quiet', '-rf', '.');

const fake = path.join(tmp, 'fake.cjs');
fs.writeFileSync(fake, `
const fs = require('fs'); const [name, ...args] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([name, ...args]) + '\\n');
if (name === 'codex' && args[1] === 'remove') {
  const file = require('path').join(require('os').homedir(), '.codex', 'config.toml');
  if (fs.existsSync(file)) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\\[mcp_servers.context-bridge\\][^[]*/, ''));
}
if (args[1] === 'add') {
  // Some real versions show the token like this.
  console.log('Added context-bridge\\nHeaders: ' + args.at(-1)); console.error('Header: ' + args.at(-1));
  if (fs.existsSync(${JSON.stringify(failing)})) process.exit(1);
}
if (name === 'devtunnel') {
  const line = args.join(' ');
  if (line === 'user show') console.log(fs.existsSync(${JSON.stringify(signedIn)}) ? 'Logged in as someone@example.com using Microsoft.' : 'Not logged in.');
  const taken = fs.existsSync(${JSON.stringify(calls)} + '.other-account') && fs.readFileSync(${JSON.stringify(calls)} + '.other-account', 'utf8');
  if (taken && (args[0] === 'show' || args[0] === 'create') && taken.startsWith(args[1])) process.exit(1);
  if (args[0] === 'create') console.log('Tunnel ID             : ' + args[1] + '.usw2');
  if (args[0] === 'show' && !fs.existsSync(${JSON.stringify(calls)} + '.created')) process.exit(2);
  if (args[0] === 'port') fs.writeFileSync(${JSON.stringify(calls)} + '.created', '');
  if (args[0] === 'host' || args[0] === 'connect') { fs.appendFileSync(${JSON.stringify(calls)} + '.pids', process.pid + '\\n'); setTimeout(() => {}, 120000); }
}
`);
for (const name of ['devtunnel', 'claude', 'copilot', 'codex']) {
  if (isWindows) fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${fake}" ${name} %*\r\n`);
  else fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${fake}" ${name} "$@"\n`, { mode: 0o755 });
}

const sys = process.env.SystemRoot;
const find = (name) => path.dirname(spawnSync(isWindows ? 'where.exe' : 'which', [name], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0]);
const PATH = [bin, path.dirname(process.execPath), find('git'), ...(isWindows ? [`${sys}\\System32`, `${sys}\\System32\\WindowsPowerShell\\v1.0`] : ['/usr/bin', '/bin'])].join(path.delimiter);
const shell = isWindows ? 'powershell.exe' : spawnSync('which', ['pwsh'], { encoding: 'utf8' }).stdout.trim();
if (!shell) { console.log('SKIPPED: needs PowerShell.'); process.exit(0); }

function machine(name) {
  const home = path.join(tmp, name);
  fs.mkdirSync(home);
  const drive = path.parse(home).root.replace(/[\\/]$/, '');
  const set = { PATH, HOME: home, USERPROFILE: home, HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length) };
  const drop = [...Object.keys(set), 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'CONTEXT_BRIDGE_HOME'];
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.includes(k.toUpperCase()))), ...set };
  const ps = (...args) => {
    const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', ...(isWindows ? ['-ExecutionPolicy', 'Bypass'] : []), ...args], { cwd: app, env, encoding: 'utf8', timeout: 120_000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  assert.equal(ps('-Command', '$HOME').out.trim(), home, 'PowerShell would use a real home folder; stopping');
  return {
    home, env, ps, file: (...p) => path.join(home, '.context-bridge', ...p),
    install: (...args) => {
      const r = ps('-File', path.join(app, 'install.ps1'), ...args);
      const curl = path.join(home, '.context-bridge', 'curl.txt');
      const secret = fs.existsSync(curl) && /Bearer ([^"]+)/.exec(fs.readFileSync(curl, 'utf8'))[1];
      // Compared without line breaks, because PowerShell wraps long errors.
      assert.ok(!secret || !r.out.replace(/\s/g, '').includes(secret), 'the token was printed');
      return r;
    },
    bridge: (...args) => {
      const extra = typeof args.at(-1) === 'object' ? args.pop() : {};
      const r = spawnSync(path.join(home, '.context-bridge', 'bin', program), args, { env: { ...env, ...extra }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    },
    stop: (part) => { try { const pid = parseInt(fs.readFileSync(path.join(home, '.context-bridge', `${part}.pid`), 'utf8'), 10); if (isWindows) spawnSync('taskkill', ['/pid', String(pid), '/t', '/f']); else process.kill(pid); } catch { /* not started */ } },
  };
}
const said = () => fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const token = (m) => /Bearer ([^"]+)/.exec(fs.readFileSync(m.file('curl.txt'), 'utf8'))[1];
const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
const main = machine('main'), box = machine('box');
const step = (text) => console.log(`PASS  ${text}`);

try {
  commit([['readme.txt', path.join(repo, '.gitattributes')]]);
  let r = main.install('main', '-Port', String(port));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Could not fetch the bridge program/);
  fs.writeFileSync(path.join(app, 'Cargo.toml'), 'version = "0.0.1"\n');
  commit([[asset, built]]);
  r = main.install('main', '-Port', String(port));
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /ACTION NEEDED[\s\S]*0\.0\.1 is not published/);
  assert.ok(!fs.existsSync(main.file('bin', program)));
  fs.copyFileSync(path.join(repo, 'Cargo.toml'), path.join(app, 'Cargo.toml'));
  step('The installer refuses to use a missing program or one that does not match the clone');

  r = main.install('main', '-Port', String(port));
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /ACTION NEEDED[\s\S]*devtunnel user login -g/);
  step('Without a Dev Tunnels sign-in, the installer stops and says what the person must do');

  fs.writeFileSync(signedIn, '');
  r = main.install('main', '-Port', String(port));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /READY: the main PC/);
  const { tunnel } = JSON.parse(main.bridge('status', '--json'));
  assert.match(tunnel, /^context-bridge-[0-9a-f]{8}\.usw2$/);
  assert.ok(said().some((c) => c.join(' ') === `devtunnel port create ${tunnel} -p ${port} --protocol http`));
  assert.ok(said().some((c) => c.join(' ') === `devtunnel host ${tunnel}`));
  assert.ok(!fs.existsSync(main.file('setup', 'main-pc.ps1')), 'the script with the token was left behind');
  assert.ok(!said().some((c) => c.includes('--allow-anonymous') || c.includes('-a')));
  step('The main PC install creates the bridge and a private tunnel, and starts both');

  const mainToken = token(main);
  r = main.install('main');
  assert.equal(r.code, 0, r.out);
  assert.equal(token(main), mainToken);
  assert.equal(said().filter((c) => c[1] === 'create').length, 1, 'a second tunnel was created');
  assert.equal(said().filter((c) => c[1] === 'host').length, 1, 'a second tunnel host was started');
  step('Running it again changes nothing');

  const pid = () => fs.readFileSync(main.file('hub.pid'), 'utf8');
  const before = pid();
  // Another program in its place stands for an older version, while the hub still runs from the renamed one.
  fs.renameSync(main.file('bin', program), main.file('bin', 'running'));
  fs.copyFileSync(process.execPath, main.file('bin', program));
  r = main.install('main');
  assert.equal(r.code, 0, r.out);
  assert.notEqual(pid(), before, 'the hub was not restarted');
  assert.equal(token(main), mainToken);
  step('A new version replaces the program and restarts the hub');

  const cargo = fs.readFileSync(path.join(app, 'Cargo.toml'), 'utf8');
  fs.writeFileSync(path.join(app, 'Cargo.toml'), 'version = "99.0.0"\n');
  r = main.install('main');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /99\.0\.0 is not published yet[\s\S]*READY/);
  fs.writeFileSync(path.join(app, 'Cargo.toml'), cargo);
  step('While a newer program is not published yet, the installed one is kept');

  const newer = (content) => {
    fs.writeFileSync(path.join(origin, asset), content, { mode: 0o755 });
    git('-C', origin, 'commit', '--quiet', '-am', 'newer');
    fs.writeFileSync(path.join(app, 'Cargo.toml'), 'version = "99.0.0"\n');
  };
  newer('this cannot run');
  const working = pid();
  r = main.install('main');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /did not let version 99\.0\.0 run, so it keeps bridge[\s\S]*READY/);
  r = main.install('main');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /99\.0\.0 was blocked on this PC before[\s\S]*READY/);
  assert.equal(pid(), working, 'the working hub was restarted');
  fs.rmSync(main.file('bin', 'blocked.txt'));
  step('A newer program that is blocked leaves the working one and its hub alone, and is not tried again');

  if (!isWindows) {
    newer('#!/bin/sh\n[ "$1" = --version ] && echo bridge 99.0.0 && exit\n[ "$1" = hub ] && exit 1\nexec "$0.old" "$@"\n');
    r = main.install('main');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /did not keep running, so this PC goes back to bridge[\s\S]*READY/);
    fs.rmSync(main.file('bin', 'blocked.txt'));
    step('When a newer hub does not keep running, the previous program comes back');
  }
  fs.copyFileSync(built, path.join(origin, asset));
  git('-C', origin, 'commit', '--quiet', '-am', 'back');
  fs.writeFileSync(path.join(app, 'Cargo.toml'), cargo);

  // A hub started for a trial in another folder holds the pid, but nothing answers on this port.
  main.stop('hub');
  main.bridge('init', '--port', String(port + 2), { CONTEXT_BRIDGE_HOME: main.file('trial') });
  const quiet = isWindows ? '' : `-RedirectStandardOutput '${main.file('trial.log')}' -RedirectStandardError '${main.file('trial.err.log')}'`;
  const started = main.ps('-Command', `$env:CONTEXT_BRIDGE_HOME = '${main.file('trial')}'; $p = Start-Process '${main.file('bin', program)}' hub -PassThru ${quiet}; "$($p.Id) $($p.StartTime.Ticks)"`).out.trim();
  fs.writeFileSync(main.file('hub.pid'), started);
  main.env.CONTEXT_BRIDGE_HOME = main.file('trial');
  r = main.install('main');
  delete main.env.CONTEXT_BRIDGE_HOME;
  assert.equal(r.code, 0, r.out);
  assert.equal(token(main), mainToken);
  assert.notEqual(pid(), started);
  step('A hub that runs for another folder is replaced, and a test folder set in the window is ignored');

  const { invite, command } = JSON.parse(main.bridge('invite', 'devbox-1', '--json'));
  assert.ok(command.endsWith(`devbox -Invite ${invite}`));
  fs.mkdirSync(path.join(box.home, '.codex'));
  fs.writeFileSync(path.join(box.home, '.codex', 'config.toml'), 'model = "x"\n');
  r = box.install('devbox', '-Invite', invite);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /READY: devbox-1/);
  assert.ok(said().some((c) => c.join(' ') === `devtunnel connect ${tunnel}`));
  const t = token(box);
  assert.ok(said().some((c) => c[0] === 'claude' && c.includes('add') && c.includes(`http://127.0.0.1:${port}/mcp`) && c.includes(`Authorization: Bearer ${t}`)), 'claude not connected');
  const copilot = (m) => JSON.parse(fs.readFileSync(path.join(m.home, '.copilot', 'mcp-config.json'), 'utf8')).mcpServers['context-bridge'];
  assert.deepEqual(copilot(box), { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${t}` }, tools: ['*'] });
  const codex = fs.readFileSync(path.join(box.home, '.codex', 'config.toml'), 'utf8');
  assert.ok(codex.startsWith('model = "x"\n') && codex.includes('[mcp_servers.context-bridge]') && codex.includes(t));
  const res = await fetch(`http://127.0.0.1:${port}/hook`, { method: 'POST', body: '{}', headers: { Authorization: `Bearer ${t}` } });
  assert.equal(res.status, 200);
  assert.match(main.bridge('log', '--json'), /"machine":"devbox-1".*"action":"join".*"allowed":true/);
  step('One command with the invite joins a devbox and connects Claude, Copilot and Codex');

  r = box.install('devbox', '-Invite', invite);
  assert.equal(r.code, 0, r.out);
  assert.equal(token(box), t);
  const other = machine('box2');
  r = other.install('devbox', '-Invite', invite);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /ACTION NEEDED[\s\S]*used or expired/);
  other.stop('tunnel');
  step('A joined devbox keeps its token, and the used invite does not work on another machine');

  fs.writeFileSync(failing, '');
  r = main.install('main');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out.replace(/\s/g, ''), /ClaudeCodewasnotconnected:claudemcpaddfailed:[^]*<token>[^]*Copilot:connected[^]*Codex:connected/);
  const broken = path.join(main.home, '.copilot', 'mcp-config.json');
  const good = fs.readFileSync(broken, 'utf8');
  fs.writeFileSync(broken, '{ not json');
  r = main.install('main');
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(broken, 'utf8'), '{ not json', 'a file that cannot be read was overwritten');
  fs.writeFileSync(broken, good);
  fs.rmSync(failing);
  step('An agent that fails is reported without the token, and the others are still connected');

  main.bridge('share', 'notes', app, '--machines', 'devbox-1');
  const asked = main.bridge('status', '--json');
  const status = async (m) => (await fetch(`http://127.0.0.1:${port}/hook`, { method: 'POST', body: '{}', headers: { Authorization: `Bearer ${m}` } })).status;
  r = main.install('main', '-NewToken');
  assert.equal(r.code, 0, r.out);
  assert.notEqual(token(main), mainToken);
  assert.deepEqual([await status(mainToken), await status(token(main)), await status(t)], [401, 200, 200]);
  assert.equal(main.bridge('status', '--json'), asked);
  assert.ok(said().some((c) => c[0] === 'claude' && c.includes(`Authorization: Bearer ${token(main)}`)));
  assert.equal(said().filter((c) => c[1] === 'host').length, 1);
  step('-NewToken replaces only the main PC token: the old one stops working; machines, shares and the hub stay');

  // After a change of account the old tunnel is out of reach, and its name is still taken.
  fs.writeFileSync(`${calls}.other-account`, tunnel);
  const oldHub = fs.readFileSync(main.file('hub.pid'), 'utf8');
  r = main.install('main');
  assert.equal(r.code, 0, r.out);
  const moved = JSON.parse(main.bridge('status', '--json')).tunnel;
  assert.match(moved, /^context-bridge-[0-9a-f]{8}\.usw2$/);
  assert.notEqual(moved, tunnel);
  assert.ok(said().some((c) => c.join(' ') === `devtunnel host ${moved}`), 'the new tunnel was not started');
  assert.match(r.out, /with a new invite/);
  assert.equal(fs.readFileSync(main.file('hub.pid'), 'utf8'), oldHub);
  assert.equal(await status(t), 200);
  step('After a change of account, the main PC gets a new tunnel and devboxes keep their access');
  console.log('\nALL PASSED');
} catch (e) {
  console.error(e);
  console.error('Calls:', fs.existsSync(calls) ? said() : 'none');
  process.exitCode = 1;
} finally {
  for (const [m, part] of [[main, 'hub'], [main, 'tunnel'], [box, 'tunnel']]) m.stop(part);
  await new Promise((resolve) => setTimeout(resolve, 500));
  // Ending a stand-in's .cmd window on Windows leaves its Node.js process, which keeps the folder in use.
  for (const pid of fs.existsSync(`${calls}.pids`) ? fs.readFileSync(`${calls}.pids`, 'utf8').trim().split('\n') : []) {
    try { process.kill(Number(pid)); } catch { /* already ended */ }
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
