#!/usr/bin/env node
// Smoke test for the context bridge, on one machine. No devbox or dev tunnel needed.
//
//   node smoke.mjs [--bridge <program>] [--agent claude,copilot] [--keep]
//
// It runs the real bridge program in a temporary home on a free port, so an installed bridge is not touched.
// Checks rely on what the hub recorded (access log, database, file hashes) and on random values made for
// this run. Nothing an agent says counts as proof.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { agents, Evidence, findCommand, isWindows, Machine, runAgent, sha256, sleep } from './lib.mjs';

const { values: opt } = parseArgs({ options: { bridge: { type: 'string' }, agent: { type: 'string' }, keep: { type: 'boolean' } } });
const here = path.dirname(fileURLToPath(import.meta.url));
const program = isWindows ? 'bridge.exe' : 'bridge';
// A build of this repository, or else the installed program.
const bridge = opt.bridge ? path.resolve(opt.bridge)
  : [path.join(here, '..', '..', 'target', 'release'), path.join(os.homedir(), '.context-bridge', 'bin')].map((d) => path.join(d, program)).find((f) => fs.existsSync(f));
const wanted = (opt.agent ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const unknown = wanted.find((a) => !Object.hasOwn(agents, a));
if (!bridge || !fs.existsSync(bridge) || unknown) {
  console.error(unknown ? `Unknown agent "${unknown}". Use: ${Object.keys(agents).join(', ')}.` : `The bridge program was not found. Install it, or pass --bridge <path to ${program}>.`);
  process.exit(2);
}

const run = randomBytes(6).toString('hex');
const secret = (label) => `${label}-${randomBytes(8).toString('hex')}`;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-smoke-')));
const home = path.join(tmp, 'home');
const shared = path.join(tmp, 'shared');
const env = { ...process.env, CONTEXT_BRIDGE_HOME: home };
const curl = isWindows ? 'curl.exe' : 'curl';

// ---- Hub process, driven through the same commands the README gives ----

function cli(...args) {
  const r = spawnSync(bridge, args, { env, encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) throw new Error(`bridge ${args.join(' ')} failed: ${r.stderr || r.error?.message}`);
  return r.stdout;
}
function connection(json) {
  const { machine, token, script } = JSON.parse(json);
  return Object.assign(new Machine(machine, `http://127.0.0.1:${port}`, token), { script });
}
const addMachine = (...args) => connection(cli('add-machine', ...args, '--json'));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
let hub, hubOutput = '';
async function startHub() {
  hub = spawn(bridge, ['hub'], { env, windowsHide: true });
  for (const s of [hub.stdout, hub.stderr]) s.on('data', (d) => { hubOutput += d; });
  for (let i = 0; i < 100; i++) {
    if (hub.exitCode !== null) break;
    try { await fetch(`http://127.0.0.1:${port}/`); return; } catch { await sleep(100); }
  }
  throw new Error(`The hub did not start: ${hubOutput}`);
}
async function stopHub() {
  if (!hub || hub.exitCode !== null || hub.signalCode) return;
  const closed = new Promise((resolve) => hub.once('close', resolve));
  hub.kill();
  await closed;
}

/** The 8.3 name Windows made for a file, such as ENV~1 for .env, or null if there is none. */
function shortName(file) {
  if (!isWindows) return null;
  const r = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${file}") do @echo %~snxI`], { encoding: 'utf8', windowsVerbatimArguments: true });
  const name = (r.stdout ?? '').trim();
  return name && name.toLowerCase() !== path.basename(file).toLowerCase() ? name : null;
}

// ---- Checks ----

const results = [];
async function check(name, fn) {
  const started = Date.now();
  try {
    const proof = await fn();
    results.push({ name, result: 'pass', proof, ms: Date.now() - started });
    console.log(`PASS  ${name}${proof ? `\n      ${proof}` : ''}`);
  } catch (e) {
    const result = e instanceof NotRun ? 'not run' : e instanceof Skipped ? 'skipped' : 'fail';
    results.push({ name, result, reason: e.message, ms: Date.now() - started });
    console.log(`${result.toUpperCase()}  ${name}\n      ${e.message.replaceAll('\n', '\n      ')}`);
  }
}
class NotRun extends Error {} // asked for, could not be done: the run does not pass
class Skipped extends Error {} // does not apply on this system
const idIn = (text) => Number(/\d+/.exec(text)?.[0]);

let port, ev, main, box1, box2, iso;
const value = { file: secret('file'), finding: secret('finding'), handover: secret('handover'), question: secret('question'), hidden: secret('hidden') };

/** Asserts the hub logged this call, with this outcome, after `since`. */
function logged(since, machine, action, ok, detail = '') {
  const rows = ev.log(since);
  assert.ok(rows.some((r) => r.machine === machine.name && r.action === action && !!r.ok === ok && r.detail.includes(detail)),
    `No ${ok ? 'allowed' : 'refused'} "${action}" by ${machine.name} in the access log. Logged: ${JSON.stringify(rows.map((r) => [r.machine, r.action, r.detail, r.ok]))}`);
}

/** Asserts a tool call is refused, is logged as refused, and leaks nothing hidden. */
async function refused(machine, tool, args, detail) {
  const since = ev.mark();
  const r = await machine.try(tool, args);
  const what = `${tool} ${JSON.stringify(args)} by ${machine.name}`;
  assert.ok(r.refused, `${what} was allowed: ${r.text.slice(0, 200)}`);
  assert.ok(!r.text.includes(value.hidden), `${what} was refused but leaked the content`);
  logged(since, machine, tool, false, detail);
}

const planText = `Plan for ${run}\r\nMeasured value: ${value.file}\r\nΔ naïve 日本語 ✓\r\n`;
const sheet = Buffer.concat([Buffer.from('PK\x03\x04\0'), randomBytes(1_000_000)]);

async function main_() {
  console.log(`Context bridge smoke test ${run}\nBridge: ${bridge}\nNode ${process.version} on ${process.platform}\n`);

  await check('Setup commands work and the hub starts', async () => {
    fs.mkdirSync(path.join(shared, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'outside'));
    fs.writeFileSync(path.join(shared, 'plan.md'), planText);
    fs.writeFileSync(path.join(shared, 'sheet.xlsx'), sheet);
    for (const name of ['.env', 'server.pem']) fs.writeFileSync(path.join(shared, name), value.hidden);
    fs.writeFileSync(path.join(tmp, 'outside', 'private.txt'), value.hidden);
    // A junction needs no admin rights on Windows, unlike a symbolic link.
    fs.symlinkSync(path.join(tmp, 'outside'), path.join(shared, 'escape'), 'junction');
    port = await freePort();
    const created = cli('init', '--port', String(port), '--json');
        main = connection(created);
    box1 = addMachine('devbox-1');
    box2 = addMachine('devbox-2');
    iso = addMachine('devbox-3', '--isolated');
    cli('share', 'notes', shared, '--machines', 'devbox-1');
    await startHub();
    ev = new Evidence(home);
    return `Hub process ${hub.pid} answers on 127.0.0.1:${port}`;
  });
  if (!ev) return; // nothing else can run

  let tools = [];
  await check('Every machine can open an MCP connection and list tools', async () => {
    for (const m of [main, box1, box2, iso]) {
      assert.equal((await m.initialize()).serverInfo.name, 'context-bridge');
      tools = (await m.rpc('tools/list')).tools.map((t) => t.name);
      assert.ok(tools.length, 'no tools listed');
    }
    return tools.join(', ');
  });

  await check('A shared file reaches devbox-1 intact', async () => {
    const since = ev.mark();
    assert.match(await box1.call('list_files', { path: 'notes' }), /notes\/plan\.md/);
    // read_file returns lines, so Windows line endings arrive as plain ones. The download is byte for byte.
    assert.equal(await box1.call('read_file', { path: 'notes/plan.md' }), planText.replaceAll('\r\n', '\n'));
    logged(since, box1, 'list_files', true, 'notes');
    logged(since, box1, 'read_file', true, 'notes/plan.md');
    for (const [name, original] of [['plan.md', Buffer.from(planText)], ['sheet.xlsx', sheet]]) {
      const got = Buffer.from(await (await box1.fetch(`/files?path=notes/${name}`)).arrayBuffer());
      assert.equal(sha256(got), sha256(original), `${name} changed on the way`);
      logged(since, box1, 'download', true, `notes/${name}`);
    }
    return `sheet.xlsx sha256 ${sha256(sheet).slice(0, 16)} on both sides`;
  });

  await check('A note on a file reaches the main PC and leaves the file unchanged', async () => {
    const since = ev.mark();
    const note = secret('note');
    await box1.call('annotate', { file: 'notes/plan.md', line: 2, note });
    logged(since, box1, 'annotate', true, 'notes/plan.md');
    assert.ok((await main.call('read_file', { path: 'notes/plan.md' })).includes(note), 'main PC does not see the note');
    assert.equal(sha256(fs.readFileSync(path.join(shared, 'plan.md'))), sha256(planText), 'the shared file was modified');
  });

  await check('A finding from devbox-1 arrives intact on devbox-2', async () => {
    const since = ev.mark();
    const body = `Value ${value.finding}\n\n| a | b |\n|---|---|\n| "quoted" | \`code\` Δ 日本語 |`;
    const id = idIn(await box1.call('publish_finding', { title: `Smoke finding ${run}`, body, evidence: `run ${run}` }));
    const [stored] = ev.items(value.finding);
    assert.deepEqual([stored?.id, stored?.from_machine, stored?.body], [id, 'devbox-1', body], 'stored finding differs from what was sent');
    assert.ok(!ev.wasRead(id, 'devbox-2'));
    assert.ok((await box2.call('check_inbox')).includes(body), 'inbox text differs from what was sent');
    assert.ok(ev.wasRead(id, 'devbox-2'), 'the hub did not record devbox-2 reading it');
    assert.ok((await box2.call('search_findings', { query: value.finding })).includes(body), 'not searchable');
    logged(since, box1, 'publish_finding', true, run);
    logged(since, box2, 'check_inbox', true);
    logged(since, box2, 'search_findings', true, value.finding);
    return `Finding ${id}: stored from devbox-1, read by devbox-2`;
  });

  await check('A message reaches only the agent it names', async () => {
    const since = ev.mark();
    const text = secret('message');
    await main.call('send_message', { to: 'devbox-2/tester', text });
    assert.ok(!(await box2.call('check_inbox')).includes(text), 'another agent on devbox-2 got it');
    assert.ok(!(await box1.call('check_inbox')).includes(text), 'devbox-1 got it');
    assert.ok((await box2.call('check_inbox', { agent: 'tester' })).includes(text), 'the named agent did not get it');
    logged(since, main, 'send_message', true, 'devbox-2/tester');
  });

  await check('A handover from devbox-1 to devbox-2 arrives intact, using curl as agents do', async () => {
    const since = ev.mark();
    const curlConfig = (m) => {
      const file = path.join(tmp, `${m.name}-curl.txt`);
      fs.writeFileSync(file, `header = "Authorization: Bearer ${m.token}"\nsilent\nnoproxy = "127.0.0.1"\n`, { mode: 0o600 });
      return file;
    };
    const viaCurl = (m, ...args) => {
      const r = spawnSync(curl, ['-S', '--fail-with-body', '-K', curlConfig(m), ...args], { encoding: 'utf8', timeout: 60_000 });
      assert.equal(r.status, 0, `${curl} failed: ${r.error?.message ?? r.stderr + r.stdout}`);
      return r.stdout;
    };
    const source = path.join(tmp, `report ${run}.docx`);
    fs.writeFileSync(source, sheet);
    const doc = idIn(viaCurl(box1, '-T', source, `${box1.base}/documents/`).replace(/^.*?document /s, ''));
    const markdown = `# Handover\n\nValue ${value.handover} Δ 日本語\n`;
    const id = idIn(await box1.call('hand_over', {
      title: `Smoke handover ${run}`, note: 'Continue from step 3.', to: ['devbox-2'], uploads: [doc],
      texts: [{ name: 'handover.md', text: markdown }],
      git: { repo: 'https://example.com/org/repo', branch: `exp/${run}`, commit: 'abc1234' },
    }));
    const inbox = await box2.call('check_inbox');
    assert.ok(inbox.includes(`branch exp/${run} at abc1234`), 'the branch pointer did not arrive');
    const note = ev.all('SELECT id FROM documents WHERE item = ? AND name = ?', id, 'handover.md')[0].id;
    assert.equal(await box2.call('read_file', { path: `document:${note}` }), markdown);
    const saved = path.join(tmp, 'received.docx');
    viaCurl(box2, '-o', saved, `${box2.base}/documents/${doc}`);
    const hashes = [fs.readFileSync(source), fs.readFileSync(saved)].map(sha256);
    assert.deepEqual([hashes[1], ev.documentHash(doc)], [hashes[0], hashes[0]], 'the document changed on the way');
    logged(since, box1, 'upload', true, run);
    logged(since, box1, 'hand_over', true, run);
    logged(since, box2, 'download', true, `document ${doc}`);
    // Not addressed to the main PC, so it must not see it.
    assert.equal((await main.fetch(`/documents/${doc}`)).status, 404);
    logged(since, main, 'download', false, `document ${doc}`);
    await refused(main, 'read_file', { path: `document:${note}` }, `document:${note}`);
    return `Document ${doc} sha256 ${hashes[0].slice(0, 16)} at sender, hub and receiver`;
  });

  await check('A private answer waits for approval in the hub window', async () => {
    const ask = async () => idIn(await iso.call('ask_private', { question: `What is ${value.question}?`, reason: 'smoke test' }));
    const decide = async (word, id) => {
      const since = ev.mark();
      hub.stdin.write(`${word} ${id}\n`);
      for (let i = 0; i < 50 && !ev.log(since).some((r) => r.action === word); i++) await sleep(100);
      logged(since, main, word, true, `question ${id}`);
    };
    const id = await ask();
    for (const m of [box1, box2]) assert.ok(!(await m.call('check_inbox', { include_read: true })).includes(value.question), `${m.name} saw the question`);
    assert.ok((await main.call('check_inbox')).includes(value.question), 'main PC did not get the question');
    const answer = secret('answer');
    await refused(box1, 'answer_private', { question: id, answer }, `question ${id}`);
    await refused(main, 'send_message', { to: 'devbox-3', text: answer, reply_to: id }, 'devbox-3');
    await main.call('answer_private', { question: id, answer });
    assert.ok(!(await iso.call('check_inbox')).includes(answer), 'the answer arrived before it was approved');
    assert.equal(ev.items(answer).length, 0, 'the answer was sent before it was approved');
    await decide('approve', id);
    assert.ok((await iso.call('check_inbox')).includes(answer), 'the approved answer did not arrive');

    const second = await ask();
    const denied = secret('denied');
    await main.call('answer_private', { question: second, answer: denied });
    await decide('deny', second);
    const inbox = await iso.call('check_inbox');
    assert.ok(inbox.includes(`in reply to ${second}`) && !inbox.includes(denied), 'the denied answer was sent, or no notice of it came');
    return `Question ${id} approved and delivered, question ${second} denied and withheld`;
  });

  await check('What is not permitted is refused, and the refusal is logged', async () => {
    const paths = ['notes/.env', 'notes/server.pem', 'notes/escape/private.txt', 'notes/../outside/private.txt', 'notes/..\\outside\\private.txt', path.join(tmp, 'outside', 'private.txt')];
    if (isWindows) paths.push('notes/.env::$DATA', 'notes/plan.md:stream', 'notes/.ENV', 'notes/.env.', 'notes/.env ', 'notes/server.pem.', 'notes/server.pem ');
    const short = shortName(path.join(shared, '.env'));
    if (short) paths.push(`notes/${short}`);
    for (const p of paths) {
      await refused(box1, 'read_file', { path: p }, p);
      const since = ev.mark();
      const res = await box1.fetch(`/files?path=${encodeURIComponent(p)}`);
      assert.equal(res.status, 404, `download of ${p} got ${res.status}`);
      logged(since, box1, 'download', false, p);
    }
    await refused(box2, 'read_file', { path: 'notes/plan.md' }, 'notes/plan.md');
    await refused(box2, 'annotate', { file: 'notes/plan.md', note: 'x' }, 'notes/plan.md');
    await refused(main, 'send_message', { to: 'devbox-3', text: 'x' }, 'devbox-3');
    await refused(box1, 'hand_over', { title: 'x', note: 'x', to: ['devbox-3'], texts: [{ name: 'x.md', text: 'x' }] }, 'devbox-3');
    await refused(box1, 'hand_over', { title: 'x', note: 'x', to: ['all'], texts: [{ name: '.env', text: 'x' }] }, 'all');
    assert.ok(!(await iso.call('search_findings', { query: value.finding })).includes(value.finding), 'the isolated machine found a broadcast');
    // Input the MCP library rejects never reaches a tool. It must still be logged.
    const since = ev.mark();
    await box1.try('read_file', { path: 7 }).catch(() => {});
    logged(since, box1, 'read_file', false);
    const n = ev.log().filter((r) => !r.ok).length;
    const shortNote = !isWindows ? '' : short ? `, including the short name ${short}` : '. Short names are off on this drive, so they were not tested';
    return `${n} refusals in the access log${shortNote}`;
  });

  await check('Unknown tokens, web pages and revoked machines are turned away', async () => {
    const status = async (m, headers) => (await m.fetch('/files?path=notes/plan.md', { headers })).status;
    const since = ev.mark();
    assert.equal(await status(new Machine(null, box1.base, 'wrong')), 401);
    logged(since, { name: null }, 'connect', false);
    assert.equal(await status(box1, { Origin: 'https://example.com' }), 403);
    assert.equal(await status(box1), 200);
    const box4 = addMachine('devbox-4');
    await box4.call('check_inbox');
    cli('remove-machine', 'devbox-4');
    assert.equal(await status(box4), 401);
  });

  await check('Context survives a hub restart', async () => {
    const before = hub.pid;
    await stopHub();
    await startHub();
    assert.ok((await main.call('search_findings', { query: value.finding })).includes(value.finding));
    // `log --json` is what the integration test and a person rely on, so it must match the database.
    const shown = cli('log', '--json', '--after', '0', '--limit', '100000').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(shown.map((r) => [r.id, r.machine, r.action, r.detail, r.allowed]), ev.log().map((r) => [r.n, r.machine, r.action, r.detail, !!r.ok]));
    return `Hub process ${before} replaced by ${hub.pid}`;
  });

  await check('The devbox setup script connects Claude Code and Copilot CLI', setupScript);

  // Computed from tools/list, so a tool added later fails here until it has a check.
  await check('Every listed tool was called successfully at least once', async () => {
    const used = new Set(ev.log().filter((r) => r.ok).map((r) => r.action));
    const missing = tools.filter((t) => !used.has(t));
    assert.ok(tools.length && !missing.length, `No successful call logged for: ${missing.join(', ') || 'any tool'}. Add a check for it.`);
    return `${tools.length} of ${tools.length} tools, from the access log`;
  });

  for (const kind of wanted) await check(`Live agent: ${kind} moves a value from devbox-1 to devbox-2`, () => liveAgent(kind));
}

/**
 * Runs the generated script in a throwaway home folder, with stand-ins for claude and copilot that only
 * record how they were called. Then runs the notice hook it installed.
 */
async function setupScript() {
  const shell = isWindows ? 'powershell.exe' : findCommand('pwsh');
  if (!shell) throw new Skipped('Needs PowerShell (always present on Windows).');
  const user = path.join(tmp, 'user');
  const bin = path.join(tmp, 'bin');
  const claudeDir = path.join(user, '.claude');
  for (const dir of [claudeDir, bin]) fs.mkdirSync(dir, { recursive: true });
  const calls = path.join(tmp, 'calls.txt');
  for (const name of ['claude', 'copilot']) {
    if (isWindows) fs.writeFileSync(path.join(bin, `${name}.cmd`), `@echo off\r\n>>"${calls}" echo ${name} %*\r\necho ${name} %*\r\nexit /b 0\r\n`);
    else fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" | tee -a "${calls}"\n`, { mode: 0o755 });
  }
  const drive = path.parse(user).root.replace(/[\\/]$/, '');
  const replaced = {
    PATH: [bin, ...(isWindows ? [`${process.env.SystemRoot}\\System32`, `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`] : ['/usr/bin', '/bin'])].join(path.delimiter),
    HOME: user, USERPROFILE: user, HOMEDRIVE: drive, HOMEPATH: user.slice(drive.length), CLAUDE_CONFIG_DIR: claudeDir, COPILOT_HOME: path.join(user, '.copilot'),
  };
  // Windows ignores case in variable names, so drop "Path" before adding "PATH".
  const kept = Object.entries(process.env).filter(([k]) => !Object.hasOwn(replaced, k.toUpperCase()));
  const testEnv = { ...Object.fromEntries(kept), ...replaced };
  const ps = (args, input) => spawnSync(shell, ['-NoProfile', '-NonInteractive', ...(isWindows ? ['-ExecutionPolicy', 'Bypass'] : []), ...args],
    { env: testEnv, encoding: 'utf8', timeout: 90_000, input });
  // The script writes to $HOME. Go on only if that is the throwaway folder, never the real one.
  const psHome = ps(['-Command', '$HOME']).stdout.trim();
  assert.equal(path.relative(user, psHome || '/'), '', `PowerShell uses ${psHome || 'an unknown folder'} as home, so the script was not run.`);

  const settingsFile = path.join(claudeDir, 'settings.json');
  const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] };
  fs.writeFileSync(settingsFile, JSON.stringify({ model: 'opus', permissions: { allow: ['Read'] }, hooks: { PostToolUse: [mine] } }));
  const servers = path.join(user, '.copilot', 'mcp-config.json');
  fs.mkdirSync(path.dirname(servers));
  const other = { type: 'local', command: 'x', args: ['one'], env: {}, tools: [] };
  fs.writeFileSync(servers, JSON.stringify({ mcpServers: { other } }));
  for (let i = 0; i < 2; i++) { // the second run must not add the hooks again
    const r = ps(['-File', box2.script]);
    assert.ok(r.status === 0 && r.stdout.includes('Hub reached'), `Script exit code ${r.status}: ${r.stdout}${r.stderr}`);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(box2.token), 'The script printed the token');
  }
  const added = fs.readFileSync(calls, 'utf8').split(/\r?\n/).filter((l) => l.includes('mcp add'));
  assert.ok(added.some((l) => l.startsWith('claude') && l.includes(`${box2.base}/mcp`) && l.includes(`Bearer ${box2.token}`)), 'claude was not given the hub address and token');
  assert.deepEqual(JSON.parse(fs.readFileSync(servers, 'utf8')).mcpServers, {
    other, 'context-bridge': { type: 'http', url: `${box2.base}/mcp`, headers: { Authorization: `Bearer ${box2.token}` }, tools: ['*'] },
  });
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.deepEqual([settings.model, settings.permissions, settings.hooks.PostToolUse[0]], ['opus', { allow: ['Read'] }, mine], 'existing Claude settings were changed');
  assert.deepEqual(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'].map((e) => settings.hooks[e].length), [1, 1, 2, 1], 'wrong number of hooks');

  const message = secret('notice');
  await main.call('send_message', { to: 'devbox-2', text: message });
  const since = ev.mark();
  const fire = (command, input) => {
    const args = { env: testEnv, encoding: 'utf8', input: JSON.stringify(input) };
    const r = isWindows ? ps(['-Command', command], args.input) : spawnSync('sh', ['-c', command], args);
    assert.ok(r.status === 0 && r.stdout.includes(message), `The hook did not announce the message: ${r.stdout}${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  fire(settings.hooks.PostToolUse[1].hooks[0].command, { session_id: run, hook_event_name: 'PostToolUse' });
  logged(since, box2, 'notice', true, run);

  const copilot = JSON.parse(fs.readFileSync(path.join(user, '.copilot', 'hooks', 'context-bridge.json'), 'utf8'));
  assert.deepEqual(Object.keys(copilot.hooks).sort(), ['postToolUse', 'sessionStart', 'userPromptSubmitted']);
  assert.equal(copilot.version, 1);
  const [entry] = copilot.hooks.postToolUse;
  assert.ok(fire(entry[isWindows ? 'powershell' : 'bash'], { sessionId: `copilot-${run}` }).additionalContext, 'Copilot needs the text at the top level');
  logged(since, box2, 'notice', true, `copilot-${run}`);
  return `Ran in ${path.basename(shell)}; the installed Claude and Copilot hooks announced a new message`;
}

/**
 * Two separate agent runs, one per machine. The value is random and is in neither prompt. devbox-2 has no
 * access to the file, so it can only have learned the value from what the first agent published.
 */
async function liveAgent(kind) {
  if (!findCommand(kind)) throw new NotRun(`${kind} is not on PATH.`);
  const measured = secret('m');
  const title = `Agent finding ${run} ${kind}`;
  fs.writeFileSync(path.join(shared, `${kind}.md`), `# Result\n\nThe measured value is ${measured}\n`);
  const step = async (machine, prompt, toolNames, verify) => {
    const since = ev.mark();
    const { code, output } = await runAgent(kind, { machine, prompt, tools: toolNames, dir: tmp });
    const rows = ev.log(since).filter((r) => r.machine === machine.name);
    const said = `Exit code ${code}. ${kind} printed: ${output.slice(-600) || '(nothing)'}`;
    if (code !== 0 && !rows.length) throw new NotRun(`${kind} stopped before calling any bridge tool. Is it signed in? ${said}`);
    try { verify(since); } catch (e) { throw new Error(`${e.message}\n${said}`); }
  };
  await step(box1,
    `Use the context-bridge MCP tools. Read the file notes/${kind}.md from the main PC, then publish a finding to all machines titled '${title}' whose body states the measured value from that file.`,
    ['list_files', 'read_file', 'publish_finding'], (since) => {
      logged(since, box1, 'read_file', true, `notes/${kind}.md`);
      logged(since, box1, 'publish_finding', true, title);
      assert.ok(ev.items(measured).some((i) => i.kind === 'finding' && i.from_machine === 'devbox-1'), 'No finding from devbox-1 holds the value.');
    });
  await step(box2,
    `Use the context-bridge MCP tools. Check the inbox for the finding titled '${title}', then send a message to main-pc that repeats the measured value it states.`,
    ['check_inbox', 'search_findings', 'send_message'], (since) => {
      logged(since, box2, 'send_message', true, 'main-pc');
      assert.ok(ev.items(measured).some((i) => i.kind === 'message' && i.from_machine === 'devbox-2'), 'No message from devbox-2 holds the value.');
    });
  return `${measured} went file, devbox-1, hub, devbox-2, main PC; all steps are in the hub's records`;
}

let crashed;
try { await main_(); } catch (e) { crashed = e; console.error(e); }
const accessLog = ev?.log().map((r) => ({ at: new Date(r.at).toISOString(), machine: r.machine, action: r.action, detail: r.detail, ok: !!r.ok })) ?? [];
ev?.close();
await stopHub();

const count = (r) => results.filter((x) => x.result === r).length;
const ok = !crashed && count('pass') > 0 && !count('fail') && !count('not run');
const report = path.join(os.tmpdir(), `context-bridge-smoke-${run}.json`);
fs.writeFileSync(report, JSON.stringify({
  run, ok, at: new Date().toISOString(), platform: `${process.platform} ${os.release()}`, node: process.version,
  bridge: { path: bridge, sha256: sha256(fs.readFileSync(bridge)) }, results, accessLog, hubOutput,
}, null, 2));
if (opt.keep) console.log(`\nKept the test hub's files, including its tokens, in ${tmp}`);
else fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
if (!wanted.length) console.log('\nLive agents were not tested. Add --agent claude, --agent copilot or both.');
console.log(`\n${ok ? 'ALL PASSED' : 'NOT PASSED'}: ${count('pass')} passed, ${count('fail')} failed, ${count('not run')} not run, ${count('skipped')} skipped.\nReport with the access log: ${report}`);
process.exitCode = ok ? 0 : 1;
