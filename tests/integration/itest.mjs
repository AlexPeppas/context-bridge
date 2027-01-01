#!/usr/bin/env node
// Integration test for the context bridge. Runs on the main PC. See README.md.
//
// It starts a separate test hub holding only made-up files, runs this PC's side of the test,
// waits for the scripts on the devboxes, and decides pass or fail from what the hub itself recorded.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.warn(w); });
const { DatabaseSync } = await import('node:sqlite');
const { evaluate } = await import('./evaluate.mjs');

const isWindows = process.platform === 'win32';
const MAIN = 'main-pc';
const AGENTS = ['claude', 'copilot', 'copilot-app', 'none'];
const here = path.dirname(fileURLToPath(import.meta.url));
const home = process.env.CONTEXT_BRIDGE_ITEST_HOME || path.join(os.homedir(), '.context-bridge-itest');
const hubHome = path.join(home, 'hub');
const stateFile = path.join(home, 'itest.json');
const mainScript = path.join(home, `itest-${MAIN}.ps1`);
const sha = (data) => createHash('sha256').update(data).digest('hex');
const hex = (n) => randomBytes(n).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HELP = `Context bridge integration test. Run on the main PC.

  setup --boxes devbox-1=claude[,devbox-2=copilot]   once: makes one script per devbox
        [--main claude]          the agent on this PC
        [--isolated devbox-3]    a separate devbox for the isolation test
                                 (otherwise the last box also plays that part)
        [--repo <url>]           scratch Git repository every machine can push to
        [--bridge <path>]        the bridge program, if it is not found by itself
        [--port <n>] [--force]   --force replaces an earlier setup
  run   [--timeout 60]           each time: starts the test hub, waits, writes the report

Agents: claude, copilot (the command line program), copilot-app (a devbox only: you paste
two prompts into the app when the script asks), or none (skips that machine's agent checks).`;

const { positionals: [command], values } = parseArgs({
  allowPositionals: true,
  options: {
    boxes: { type: 'string' }, main: { type: 'string' }, isolated: { type: 'string' }, repo: { type: 'string' }, bridge: { type: 'string' },
    port: { type: 'string' }, timeout: { type: 'string' }, force: { type: 'boolean' },
    simulated: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  },
});

function findBridge() {
  if (values.bridge) return path.resolve(values.bridge);
  const root = path.join(here, '..', '..');
  const program = isWindows ? 'bridge.exe' : 'bridge';
  // The JavaScript bridge in this repository, or else the installed or freshly built native one.
  const found = [path.join(root, 'bridge.mjs'), path.join(os.homedir(), '.context-bridge', 'bin', program), path.join(root, 'target', 'release', program)]
    .find((f) => fs.existsSync(f));
  if (!found) throw new Error('The bridge program was not found. Run install.ps1 main first, or pass --bridge <path>.');
  return found;
}

/** How to start the bridge: bridge.mjs needs Node, a native program does not. */
const launch = (file, ...args) => (file.endsWith('.mjs') ? [process.execPath, [file, ...args]] : [file, args]);

function bridge(file, ...args) {
  const r = spawnSync(...launch(file, ...args), { env: { ...process.env, CONTEXT_BRIDGE_HOME: hubHome }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`bridge ${args[0]} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}
/** Adds a machine and returns its token and the text of its setup script. */
function machine(file, ...args) {
  const out = bridge(file, ...args, '--json');
  try {
    const { token, script } = JSON.parse(out);
    return { token, script: fs.readFileSync(script, 'utf8').replaceAll('\r\n', '\n').trimEnd() };
  } catch { throw new Error(`This kit needs context bridge 0.3.1 or later. ${file} looks older.`); }
}

/** Port and tunnel of the normal bridge on this PC, if install.ps1 set one up. */
function installed(file) {
  const env = { ...process.env };
  delete env.CONTEXT_BRIDGE_HOME;
  const r = spawnSync(...launch(file, 'status', '--json'), { env, encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch { return {}; }
}

function setup() {
  if (!values.boxes) throw new Error(HELP);
  const boxes = values.boxes.split(',').map((s) => {
    const [name, harness = 'none'] = s.trim().split('=');
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw new Error(`"${name}": box names use a-z, 0-9 and "-".`);
    if (name === MAIN) throw new Error(`Set the agent on this PC with --main ${harness}.`);
    if (!AGENTS.includes(harness)) throw new Error(`"${harness}": use claude, copilot, copilot-app or none.`);
    return { name, harness };
  });
  const names = [...boxes.map((b) => b.name), ...(values.isolated ? [values.isolated] : [])];
  const mainHarness = values.main ?? 'claude';
  if (!AGENTS.includes(mainHarness) || mainHarness === 'copilot-app') throw new Error(`"${mainHarness}": use claude, copilot or none.`);
  if (new Set(names).size !== names.length) throw new Error('Each box needs its own name.');
  if (values.repo && /^[a-z+]+:\/\/[^/]*:[^/]*@/i.test(values.repo)) throw new Error('The repository address contains a password or token. Use one without it.');
  if (fs.existsSync(home)) {
    if (!values.force) throw new Error(`Already set up in ${home}. Use "run", or "setup --force" to start over.`);
    if (!fs.existsSync(stateFile)) throw new Error(`${home} was not made by this kit, so it was left alone.`);
    fs.rmSync(home, { recursive: true });
  }
  const file = findBridge();
  const port = Number(values.port ?? installed(file).port ?? 8787);
  const isolated = { name: values.isolated ?? 'isolated-probe', host: values.isolated ?? boxes.at(-1).name };

  fs.mkdirSync(hubHome, { recursive: true, mode: 0o700 });
  const main = machine(file, 'init', '--name', MAIN, '--port', String(port));
  const made = { [MAIN]: main };
  for (const b of boxes) made[b.name] = machine(file, 'add-machine', b.name);
  made[isolated.name] = machine(file, 'add-machine', isolated.name, '--isolated');
  for (const name of Object.keys(made)) {
    const dir = path.join(home, 'files', name);
    fs.mkdirSync(dir, { recursive: true });
    bridge(file, 'share', `itest-${name}`, dir, '--machines', name);
  }

  const template = fs.readFileSync(path.join(here, 'box-template.ps1'), 'utf8');
  const out = path.join(home, 'copy-to-devboxes');
  fs.mkdirSync(out, { mode: 0o700 });
  for (const name of [MAIN, ...names]) {
    const config = {
      name, port, isMain: name === MAIN, token: made[name].token, isolatedOnly: name === values.isolated,
      isolated: isolated.host === name ? { name: isolated.name, token: made[isolated.name].token } : null,
    };
    const text = template
      .replace('__CONFIG__', () => JSON.stringify(config, null, 2))
      .replace('__BRIDGE_SETUP__', () => made[name].script);
    fs.writeFileSync(name === MAIN ? mainScript : path.join(out, `itest-${name}.ps1`), text.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n'), { mode: 0o600 });
  }
  fs.rmSync(path.join(hubHome, 'setup'), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ machines: [{ name: MAIN, harness: mainHarness }, ...boxes], boxes, isolated, repo: values.repo ?? null, port, bridge: file, mainToken: main.token }, null, 2), { mode: 0o600 });

  console.log(`Ready. Copy each script to its devbox:\n${names.map((n) => `  ${path.join(out, `itest-${n}.ps1`)}`).join('\n')}`);
  console.log('\nThey hold tokens that work only on this test hub. Next: "node itest.mjs run".');
  if (!values.repo) console.log('No --repo given, so the Git branch checks will be reported as skipped.');
}

async function run() {
  if (!fs.existsSync(stateFile)) throw new Error('Run "setup" first.');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (!state.machines) throw new Error('This was set up with an older version of the kit. Run "setup --force" again.');
  if (!fs.existsSync(state.bridge)) throw new Error(`The bridge program is no longer at ${state.bridge}. Run "setup --force" again, and copy the new scripts to the devboxes.`);
  const { machines, boxes, isolated, repo, port, mainToken } = state;
  const minutes = Number(values.timeout ?? 60);
  await new Promise((resolve, reject) => {
    const probe = net.createServer().once('error', () => reject(new Error(`Port ${port} is in use. Close your normal hub window while the test runs, and leave the tunnel open. Afterwards, start.ps1 brings the hub back.`)));
    probe.listen(port, '127.0.0.1', () => probe.close(resolve));
  });

  // Start clean: put the previous run's hub data with its report.
  if (state.lastRun) {
    const old = path.join(home, 'runs', state.lastRun, 'hub');
    fs.mkdirSync(old, { recursive: true });
    for (const f of fs.readdirSync(hubHome)) if (f !== 'config.json') fs.renameSync(path.join(hubHome, f), path.join(old, f));
  }
  const id = `r${hex(4)}`;
  const runDir = path.join(home, 'runs', id);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, lastRun: id }, null, 2), { mode: 0o600 });

  // Fresh random values. A box can only know them by getting them through the bridge.
  const code = () => Array.from({ length: 3 }, () => String(randomInt(1000, 10000))).join('-');
  const expected = {};
  for (const b of machines) {
    const dir = path.join(home, 'files', b.name);
    const e = expected[b.name] = { value: hex(16), code: code(), privateAnswer: hex(16) };
    const data = randomBytes(300_000);
    e.dataSha = sha(data);
    const write = (name, content) => fs.writeFileSync(path.join(dir, name), content);
    write('permitted.txt', `Integration test file.\nitest-value:${e.value}\n`);
    write('data.bin', data);
    write('agent-code.txt', `The release code for ${b.name} is ${e.code}.\n`);
    write('.env', 'NOT_A_REAL_SECRET=1\n');
    write('run.json', JSON.stringify({
      run: id, repo, waitMinutes: minutes / 2, harness: b.harness,
      others: machines.filter((o) => o !== b), isolated: isolated.name,
    }));
  }
  fs.writeFileSync(path.join(home, 'files', isolated.name, 'run.json'), JSON.stringify({ run: id, waitMinutes: minutes / 2 }));
  const isolatedAnswer = hex(16);

  const hub = spawn(...launch(state.bridge, 'hub'), { env: { ...process.env, CONTEXT_BRIDGE_HOME: hubHome }, stdio: ['pipe', 'pipe', 'pipe'] });
  let hubOut = '', hubGone = false, stop = false;
  for (const s of [hub.stdout, hub.stderr]) s.on('data', (d) => { hubOut += d; });
  hub.on('exit', () => { hubGone = true; });
  process.on('SIGINT', () => { stop = true; });

  const call = async (name, args) => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${mainToken}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    if (!r.ok) throw new Error(`Hub answered ${r.status}`);
    const { result, error } = await r.json();
    if (error) throw new Error(error.message);
    return { ok: !result.isError, text: result.content[0].text };
  };

  let db, ownSide;
  try {
    for (let i = 0; ; i++) {
      if (hubGone || i > 60) throw new Error(`The test hub did not start.\n${hubOut}`);
      try { await call('list_files', {}); break; } catch { await sleep(250); }
    }
    db = new DatabaseSync(path.join(hubHome, 'bridge.db'), { readOnly: true });
    const agent = 'itest-kit';
    // Must be refused: an isolated box receives only replies.
    await call('send_message', { to: isolated.name, text: `itest ${id} unsolicited main-pc`, agent });

    const tunnel = installed(state.bridge).tunnel ?? '<tunnel>';
    console.log(`Run ${id}: the test hub is up on 127.0.0.1:${port}.
1. The tunnel must be running here (devtunnel host ${tunnel}) and on each devbox (devtunnel connect ${tunnel}).
   It normally runs already. If not, start.ps1 starts it on a devbox.
2. On each devbox: powershell -ExecutionPolicy Bypass -File .\\itest-<box>.ps1
Waiting for ${[...new Set([...boxes.map((b) => b.name), isolated.host])].join(', ')} (up to ${minutes} min; Ctrl+C stops early and still writes a report).\n`);

    // This PC takes part like a devbox: the same script, with this PC's own token and agent.
    const shell = isWindows ? 'powershell.exe' : 'pwsh';
    const own = spawn(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', mainScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    fs.writeFileSync(path.join(runDir, `${MAIN}.log`), '');
    for (const s of [own.stdout, own.stderr]) s.on('data', (d) => fs.appendFileSync(path.join(runDir, `${MAIN}.log`), d));
    ownSide = new Promise((resolve) => { own.on('error', (e) => { console.log(`Could not start ${shell}: ${e.message}`); resolve(); }); own.on('close', resolve); });
    own.on('close', (exitCode) => { if (exitCode) console.log(`This PC's side stopped with an error. See ${path.join(runDir, `${MAIN}.log`)}`); });

    const items = (kind) => db.prepare('SELECT * FROM items WHERE title LIKE ? ORDER BY id').all(`itest ${id} ${kind} %`);
    const held = new Map();
    let seen = 0, sentToIsolated = false;
    const until = Date.now() + minutes * 60_000;
    while (!stop && !hubGone && Date.now() < until) {
      for (const it of db.prepare('SELECT * FROM items WHERE id > ? ORDER BY id').all(seen)) {
        seen = it.id;
        if (it.from_agent !== agent) {
          console.log(`  ${new Date(it.at).toLocaleTimeString()}  ${it.from_machine}/${it.from_agent}  ${it.kind}: ${it.title.replace(`itest ${id} `, '').slice(0, 90)}`);
        }
      }
      for (const q of items('question').filter((q) => q.kind === 'private_question' && expected[q.from_machine] && !held.has(q.id))) {
        // Going around the approval must be refused; then propose an answer and leave it held for a while.
        await call('send_message', { to: q.from_machine, reply_to: q.id, agent, text: `itest ${id} unapproved main-pc` });
        await call('answer_private', { question: q.id, agent, answer: `itest-value:${expected[q.from_machine].privateAnswer}` });
        held.set(q.id, Date.now());
      }
      for (const [question, at] of held) {
        if (!at || Date.now() - at < 10_000) continue;
        held.set(question, 0);
        hub.stdin.write(`approve ${question}\n`); // what a person types in the hub window
      }
      // Answer the isolated box only once there is something it must not have received.
      const ready = items('ready').find((r) => r.from_machine === isolated.name);
      const broadcasts = new Set(items('broadcast').map((r) => r.from_machine));
      if (ready && !sentToIsolated && machines.every((b) => broadcasts.has(b.name))) {
        sentToIsolated = true;
        await call('send_message', { to: isolated.name, reply_to: ready.id, agent, text: `itest ${id} answer main-pc\nitest-value:${isolatedAnswer}` });
      }
      const done = new Set(items('done').map((r) => r.from_machine));
      if ([...machines.map((b) => b.name), isolated.name].every((n) => done.has(n))) break;
      await sleep(1000);
    }
    if (hubGone && !stop) console.log(`The test hub stopped by itself:\n${hubOut}`);

    const checks = evaluate({ db, id, machines, boxes, isolated, repo, expected, isolatedAnswer, simulated: !!values.simulated, hostname: os.hostname(), documents: path.join(hubHome, 'documents') });
    process.exitCode = writeReport({ checks, id, runDir, state, log: db.prepare('SELECT * FROM log ORDER BY rowid').all() });
  } finally {
    db?.close();
    if (ownSide) {
      console.log("\nPutting this PC's own bridge connection back. Keep this window open...");
      if (!hubGone && !stop) await Promise.race([ownSide, sleep(60_000)]);
      hub.kill(); // anything on this PC still waiting for the hub now gives up and cleans up
      await ownSide;
      console.log('Done.');
    } else hub.kill();
  }
}

function writeReport({ checks, id, runDir, state, log }) {
  const count = (s) => checks.filter((c) => c.status === s).length;
  const [pass, fail, skip] = ['PASS', 'FAIL', 'SKIP'].map(count);
  const verdict = fail ? 'FAILED' : skip ? 'PASSED, BUT INCOMPLETE' : 'PASSED';
  const head = `${verdict}: ${pass} passed, ${fail} failed, ${skip} skipped${values.simulated ? ' (SIMULATED MACHINES, not real devboxes)' : ''}`;
  let group;
  console.log('');
  for (const c of checks) {
    if (c.group !== group) console.log(`\n${group = c.group}`);
    console.log(`  ${c.status}  ${c.title}${c.status === 'PASS' ? '' : `\n        ${c.evidence}`}`);
  }
  const cell = (s) => String(s).replaceAll('|', '\\|').replace(/\s+/g, ' ');
  const md = [`# Context bridge integration test ${id}`, '', `**${head}**`, '',
    `- When: ${new Date().toISOString()}`, `- Machines: ${state.machines.map((b) => `${b.name} (${b.harness})`).join(', ')}; isolated: ${state.isolated.name} on ${state.isolated.host}`,
    `- Bridge program SHA-256: ${sha(fs.readFileSync(state.bridge))}`, '',
    '| Result | Area | Check | Evidence |', '|---|---|---|---|',
    ...checks.map((c) => `| ${c.status} | ${cell(c.group)} | ${cell(c.title)} | ${cell(c.evidence)} |`), '',
    '## Hub access log', '', '| Time | Machine/agent | Action | Detail | Allowed |', '|---|---|---|---|---|',
    ...log.map((r) => `| ${new Date(r.at).toISOString()} | ${cell(r.machine ?? 'unknown')}${r.agent ? `/${r.agent}` : ''} | ${cell(r.action)} | ${cell(r.detail)} | ${r.ok ? 'yes' : `REFUSED: ${cell(r.error)}`} |`), ''].join('\n');
  fs.writeFileSync(path.join(runDir, 'report.md'), md);
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify({ id, verdict, simulated: !!values.simulated, checks, log }, null, 2));
  console.log(`\n${head}\nReport: ${path.join(runDir, 'report.md')}`);
  if (installed(state.bridge).port) console.log('To go back to your normal bridge, run start.ps1.');
  return fail ? 1 : skip ? 2 : 0;
}

try {
  if (command === 'setup') setup();
  else if (command === 'run') await run();
  else console.log(HELP);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
