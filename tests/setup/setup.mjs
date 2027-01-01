#!/usr/bin/env node
// Runs the program the way a new devbox does, against a real hub, in throwaway folders on one machine.
// `devtunnel`, `claude` and `copilot` are stand-ins that record how they were called. The stand-in tunnel forwards the
// devbox's port to the hub's, so the devbox reaches the hub only while its `devtunnel connect` runs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const isWindows = process.platform === 'win32';
const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const name = isWindows ? 'bridge.exe' : 'bridge';
const built = path.resolve(process.argv[2] ?? path.join(repo, 'target', 'release', name));
if (!isWindows && spawnSync('which', ['pwsh']).status) { console.log('SKIPPED: needs PowerShell.'); process.exit(0); }
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge setup ')));
const at = (...p) => path.join(tmp, ...p);
const [bin, calls, signedIn] = [at('bin'), at('calls.txt'), at('signed-in')];
for (const d of [bin, at('home'), at('Downloads')]) fs.mkdirSync(d);
const TUNNEL = 'context-bridge-0a1b2c3d.usw2';
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const hubPort = await freePort();
let boxPort;
// Windows hands out ports in order, and the hub's status page takes the one after the hub's.
do boxPort = await freePort(); while (boxPort === hubPort + 1);

fs.writeFileSync(at('fake.cjs'), `
const fs = require('fs'); const [name, ...args] = process.argv.slice(2); const line = args.join(' ');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([name, ...args, process.pid]) + '\\n');
if (name !== 'devtunnel') process.exit(0);
const account = fs.existsSync(${JSON.stringify(signedIn)}) && fs.readFileSync(${JSON.stringify(signedIn)}, 'utf8');
if (line === 'user show') console.log(account ? 'Logged in as someone using ' + account + '.' : 'Not logged in.');
if (line === 'user login -g') process.exit(1); // no browser here, so the code sign-in has to be tried
if (line === 'user login -g -d') fs.writeFileSync(${JSON.stringify(signedIn)}, 'GitHub');
if (line === 'list') console.log('Found 2 tunnels.\\n\\nTunnel ID                      Host Connections\\nweb-app.usw2                   0\\n' + (account === 'GitHub' ? '${TUNNEL}   1' : ''));
if (args[0] === 'port') console.log('Port Number  Protocol  Current Connections\\n${boxPort}        http      0');
if (args[0] === 'connect') require('net').createServer((c) => {
  const up = require('net').connect(${hubPort}, '127.0.0.1'); c.pipe(up).pipe(c); c.on('error', () => up.destroy()); up.on('error', () => c.destroy());
}).listen(${boxPort}, '127.0.0.1');
`);
for (const tool of ['devtunnel', 'claude', 'copilot']) {
  if (isWindows) fs.writeFileSync(path.join(bin, `${tool}.cmd`), `@"${process.execPath}" "${at('fake.cjs')}" ${tool} %*\r\n`);
  else fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${at('fake.cjs')}" ${tool} "$@"\n`, { mode: 0o755 });
}

const sys = process.env.SystemRoot;
const PATH = [bin, path.dirname(process.execPath), ...(isWindows ? [`${sys}\\System32`, `${sys}\\System32\\WindowsPowerShell\\v1.0`] : ['/usr/local/bin', '/usr/bin', '/bin'])].join(path.delimiter);
const set = { PATH, HOME: at('home'), USERPROFILE: at('home'), HOMEDRIVE: tmp.slice(0, 2), HOMEPATH: at('home').slice(2), COMPUTERNAME: 'CPC-Test_1', LOCALAPPDATA: at('home') };
const drop = [...Object.keys(set), 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME', 'CONTEXT_BRIDGE_HOME'];
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.includes(k.toUpperCase()))), ...set };
const main = { ...env, CONTEXT_BRIDGE_HOME: at('main') };
const box = (...p) => at('home', '.context-bridge', ...p);
const said = () => fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const step = (text) => console.log(`PASS  ${text}`);

async function until(what, check, seconds = 40) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const found = await check();
    if (found) return found;
  }
  throw new Error(`Timed out: ${what}`);
}
function start(program, args, options) {
  const child = spawn(program, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
  const run = { child, out: '', code: null };
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { run.out += d; });
  child.on('exit', (code) => { run.code = code; });
  return run;
}
const answers = async (port) => { try { return (await fetch(`http://127.0.0.1:${port}/hook`, { method: 'POST', body: '{}' })).status === 401; } catch { return false; } };
// Killed with its children, because on Windows the stand-in runs below a .cmd file.
const kill = (pid) => { if (isWindows) spawnSync('taskkill', ['/pid', String(pid), '/t', '/f']); else try { process.kill(pid); } catch { /* gone */ } };
const tunnels = () => said().filter((c) => c[0] === 'devtunnel' && c[1] === 'connect');
// Windows finds the Startup folder through USERPROFILE, so this is the throwaway one.
const startup = at('home', 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
if (isWindows) fs.mkdirSync(startup, { recursive: true });

let hub;
try {
  const made = spawnSync(built, ['init', '--port', String(hubPort)], { env: main, encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  hub = start(built, ['hub'], { env: main });
  await until('the hub starts', () => answers(hubPort));

  const opened = at('Downloads', isWindows ? 'context-bridge.exe' : 'context-bridge');
  fs.copyFileSync(built, opened);
  fs.writeFileSync(signedIn, 'Microsoft');
  let r = start(opened, [], { env });
  const code = await until('a code is shown', () => { if (r.code !== null) throw new Error(r.out); return /type: {3}approve ([A-Z]{4})/.exec(r.out)?.[1]; }, 90);
  assert.match(r.out, /has no context bridge tunnel: Logged in as someone using Microsoft/);
  assert.ok(said().some((c) => c.slice(0, 5).join(' ') === 'devtunnel user login -g -d'), 'the code sign-in was not tried');
  step('Opened on a devbox with a Microsoft sign-in that cannot see the main PC, it signs in with GitHub, finds the main PC and shows a code');

  await until('the hub window announces it', () => /"CPC-Test_1" wants to join/.test(hub.out));
  assert.ok(!hub.out.includes(code), 'the hub window shows the code');
  hub.child.stdin.write(`approve ${code} devbox-7\n`);
  await until('setup ends', () => r.code !== null, 90);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /READY: devbox-7/);
  const token = /Bearer ([^"]+)/.exec(fs.readFileSync(box('curl.txt'), 'utf8'))[1];
  assert.ok(!r.out.includes(token) && !hub.out.includes(token), 'a token was printed');
  assert.ok(said().some((c) => c[0] === 'claude' && c.includes('add') && c.includes(`Authorization: Bearer ${token}`)), 'claude not connected');
  assert.equal(JSON.parse(fs.readFileSync(at('home', '.copilot', 'mcp-config.json'), 'utf8')).mcpServers['context-bridge'].headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(fs.readdirSync(box('setup')), [], 'the script with the token was left behind');
  assert.equal(fs.readFileSync(box('name.txt'), 'utf8'), 'devbox-7');
  assert.ok(fs.existsSync(box('bin', name)));
  if (isWindows) assert.deepEqual(fs.readdirSync(startup), ['Context bridge.lnk'], r.out);
  step('After "approve" in the hub window, it connects the agents and leaves no token behind');

  await until('the devbox reports', () => { hub.child.stdin.write('machines\n'); return /devbox-7 \(CPC-Test_1\): connected/.test(hub.out); }, 80);
  step('The hub window lists the devbox as connected');

  const before = tunnels().length;
  kill(tunnels().at(-1).at(-1));
  await until('the tunnel comes back', async () => tunnels().length > before && await answers(boxPort));
  step('A tunnel that stops is opened again');

  fs.writeFileSync(box('devbox.json'), JSON.stringify({ tunnel: 'context-bridge-ffffffff.usw2', port: boxPort }));
  r = start(opened, [], { env });
  await until('setup ends', () => r.code !== null, 90);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /approve [A-Z]{4}/);
  assert.equal(/Bearer ([^"]+)/.exec(fs.readFileSync(box('curl.txt'), 'utf8'))[1], token);
  await until('the devbox answers', () => answers(boxPort));
  assert.equal(JSON.parse(fs.readFileSync(box('devbox.json'), 'utf8')).tunnel, TUNNEL);
  assert.ok(!fs.existsSync(box('bin', 'bridge.old')), 'an identical program was replaced');
  step('Opened again after the main PC got a new tunnel, it finds that one, needs no approval and keeps its token');

  fs.writeFileSync(box('connect.id'), 'stop');
  await new Promise((r) => setTimeout(r, 3000)); // the program checks each second
  // On Windows it ended the stand-in's .cmd, but not the Node.js process behind it. The real devtunnel is one process.
  if (isWindows) for (const c of tunnels()) kill(c.at(-1));
  await until('the connection closes', async () => !(await answers(boxPort)));
  const shell = isWindows ? 'powershell.exe' : 'pwsh';
  const scripts = spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(repo, 'install.ps1'), 'devbox'], { env, encoding: 'utf8', timeout: 90_000 });
  assert.equal(scripts.status, 0, scripts.stdout + scripts.stderr);
  assert.match(scripts.stdout, /READY: devbox-7/);
  assert.equal(/Bearer ([^"]+)/.exec(fs.readFileSync(box('curl.txt'), 'utf8'))[1], token);
  step('A devbox that stops using the program continues with the scripts, without an invite');
  console.log('\nALL PASSED');
} catch (e) {
  console.error(e);
  console.error('Hub:', hub?.out, '\nCalls:', fs.existsSync(calls) ? said() : 'none');
  process.exitCode = 1;
} finally {
  if (fs.existsSync(box())) fs.writeFileSync(box('connect.id'), 'stop'); // tells the connect process to end
  await new Promise((r) => setTimeout(r, 2500));
  if (fs.existsSync(calls)) for (const c of tunnels()) kill(c.at(-1));
  if (hub) kill(hub.child.pid);
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
