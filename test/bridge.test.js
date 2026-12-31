import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import * as cfg from '../src/config.js';
import { isUnsafePart } from '../src/files.js';
import { startHub } from '../src/hub.js';
import { openStore } from '../src/store.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
const home = path.join(tmp, 'home');
const notes = path.join(tmp, 'notes');
const tokens = {}, clients = {};
let hub, base;

async function connect(token) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
async function call(who, name, args = {}) {
  const r = await clients[who].callTool({ name, arguments: args });
  return { text: r.content[0].text, error: !!r.isError };
}
const get = (p, token, headers = {}) => fetch(base + p, { headers: { Authorization: `Bearer ${token}`, ...headers } });
const hook = async (who, session, event = 'PostToolUse') => (await fetch(`${base}/hook`, {
  method: 'POST', headers: { Authorization: `Bearer ${tokens[who]}` }, body: JSON.stringify({ session_id: session, hook_event_name: event }),
})).json();

before(async () => {
  fs.mkdirSync(path.join(notes, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(notes, 'plan.md'), 'one\ntwo\nthree');
  fs.writeFileSync(path.join(notes, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(notes, 'sheet.xlsx'), Buffer.from([80, 75, 0, 1, 2, 255]));
  fs.writeFileSync(path.join(tmp, 'outside.txt'), 'private');
  fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(notes, 'link.txt'));
  fs.symlinkSync(path.join(notes, '.env'), path.join(notes, 'innocent.txt'));
  tokens.main = cfg.initConfig(home, { port: 8787 });
  tokens.box1 = cfg.addMachine(home, 'devbox-1');
  tokens.box2 = cfg.addMachine(home, 'devbox-2');
  tokens.iso = cfg.addMachine(home, 'devbox-3', { isolated: true });
  cfg.addShare(home, 'notes', notes, ['devbox-1']);
  hub = await startHub(home, { port: 0 });
  base = `http://127.0.0.1:${hub.port}`;
  for (const k of Object.keys(tokens)) clients[k] = await connect(tokens[k]);
});
after(async () => { await hub.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('a permitted devbox reads a file; others cannot tell it exists', async () => {
  assert.equal((await call('box1', 'read_file', { path: 'notes/plan.md' })).text, 'one\ntwo\nthree');
  assert.match((await call('box1', 'read_file', { path: 'notes/plan.md', offset: 2, limit: 1 })).text, /^two\n\n\[3 lines/);
  const refused = await call('box2', 'read_file', { path: 'notes/plan.md' });
  assert.ok(refused.error);
  assert.match((await call('box2', 'list_files')).text, /Nothing is shared/);
  assert.equal((await call('main', 'read_file', { path: 'notes/plan.md' })).error, false);
});

test('secrets, traversal and links cannot escape the share', async () => {
  for (const p of ['notes/.env', 'notes/innocent.txt', 'notes/link.txt', 'notes/../outside.txt', 'notes/..\\outside.txt', '/etc/passwd', '__proto__/x', 'constructor', '']) {
    assert.ok((await call('box1', 'read_file', { path: p })).error, p);
    assert.equal((await get(`/files?path=${encodeURIComponent(p)}`, tokens.box1)).status, 404, p);
  }
  const listing = (await call('box1', 'list_files', { path: 'notes' })).text;
  assert.doesNotMatch(listing, /env|link|innocent/);
  assert.match(listing, /notes\/sub\//);
});

test('a non-text file is downloadable byte for byte', async () => {
  assert.match((await call('box1', 'read_file', { path: 'notes/sheet.xlsx' })).text, /curl/);
  const r = await get('/files?path=notes/sheet.xlsx', tokens.box1);
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [80, 75, 0, 1, 2, 255]);
  assert.equal((await get('/files?path=notes/sheet.xlsx', tokens.box2)).status, 404);
});

test('annotations reach later readers and leave the file alone', async () => {
  await call('box1', 'annotate', { file: 'notes/sub/../plan.md', note: 'x' }).then((r) => assert.ok(r.error));
  await call('box1', 'annotate', { file: 'notes//plan.md', line: 2, note: 'two is outdated', agent: 'claude' });
  assert.match((await call('main', 'read_file', { path: 'notes/plan.md' })).text, /line 2: two is outdated \(devbox-1\/claude/);
  assert.equal(fs.readFileSync(path.join(notes, 'plan.md'), 'utf8'), 'one\ntwo\nthree');
  assert.ok((await call('box2', 'annotate', { file: 'notes/plan.md', note: 'x' })).error);
});

test('a broadcast reaches every other machine once per agent, and is searchable', async () => {
  const r = await call('box1', 'publish_finding', { title: 'Treatment A fails above 10k rows', body: 'Out of memory in "join".', evidence: 'run 42' });
  assert.match(r.text, /Published finding/);
  for (const who of ['box2', 'main']) {
    assert.match((await call(who, 'check_inbox')).text, /Treatment A fails/);
    assert.equal((await call(who, 'check_inbox')).text, 'Nothing new.');
  }
  assert.match((await call('box2', 'check_inbox', { agent: 'second' })).text, /Treatment A fails/);
  assert.match((await call('box2', 'check_inbox', { include_read: true })).text, /Treatment A fails/);
  assert.equal((await call('box1', 'check_inbox')).text, 'Nothing new.');
  assert.match((await call('box2', 'search_findings', { query: 'treatment "A" OR (10k' })).text, /run 42/);
  assert.ok(fs.readdirSync(path.join(home, 'findings')).some((f) => f.includes('treatment-a-fails')));
});

test('a long finding is shortened in search and read in full by its id, only where it is visible', async () => {
  const sent = await call('box1', 'publish_finding', { title: 'Long capybara report', body: `${'word '.repeat(600)}\nthe end`, to: ['devbox-2'] });
  const id = /\d+/.exec(sent.text)[0];
  const found = (await call('box2', 'search_findings', { query: 'capybara' })).text;
  assert.ok(found.length < 1000 && found.includes(`finding:${id}`), found);
  assert.match((await call('box2', 'read_file', { path: `finding:${id}` })).text, /the end/);
  assert.match((await call('box2', 'read_file', { path: `finding:${id}`, limit: 1 })).text, /Continue with offset 2/);
  assert.ok((await call('main', 'read_file', { path: `finding:${id}` })).error);
  assert.match((await call('box2', 'check_inbox')).text, /the end/, 'the inbox keeps full text');
});

test('a finding sent to one machine is hidden from the rest', async () => {
  const id = Number((await call('box1', 'publish_finding', { title: 'zebra only', body: 'b', to: ['main-pc'] })).text.match(/\d+/)[0]);
  assert.match((await call('main', 'search_findings', { query: 'zebra' })).text, /zebra only/);
  assert.match((await call('box2', 'search_findings', { query: 'zebra' })).text, /No matching/);
  assert.ok((await call('box2', 'annotate', { finding: id, note: 'x' })).error);
  assert.ok((await call('box2', 'send_message', { to: 'main-pc', text: 'x', reply_to: id })).error);
});

test('messages can target one agent; unknown machines are an error', async () => {
  await call('main', 'send_message', { to: 'devbox-2/tester', text: 'please rerun' });
  assert.equal((await call('box2', 'check_inbox')).text, 'Nothing new.');
  assert.match((await call('box2', 'check_inbox', { agent: 'tester' })).text, /please rerun/);
  assert.match((await call('main', 'send_message', { to: 'devbox-9', text: 'x' })).text, /No machine named/);
});

test('an isolated box can publish but only receives replies', async () => {
  await call('box1', 'publish_finding', { title: 'giraffe result', body: 'b' });
  assert.equal((await call('iso', 'check_inbox')).text, 'Nothing new.');
  assert.match((await call('iso', 'search_findings', { query: 'giraffe' })).text, /No matching/);
  assert.ok((await call('main', 'send_message', { to: 'devbox-3', text: 'hint' })).error);
  await call('iso', 'publish_finding', { title: 'okapi result', body: 'b' });
  assert.match((await call('box2', 'search_findings', { query: 'okapi' })).text, /okapi result/);
});

test('ask_private goes only to the main PC, and the answer comes back, even to an isolated box', async () => {
  const id = Number((await call('iso', 'ask_private', { question: 'What share is tech?', reason: 'rebalancing' })).text.match(/\d+/)[0]);
  assert.doesNotMatch((await call('box2', 'check_inbox', { include_read: true })).text, /tech\?/);
  assert.match((await call('main', 'check_inbox')).text, /answer_private/);
  assert.ok((await call('main', 'send_message', { to: 'devbox-3', text: 'about 40%', reply_to: id })).error, 'cannot skip approval');
  assert.ok((await call('box2', 'answer_private', { question: id, answer: 'x' })).error);
  assert.equal((await call('main', 'answer_private', { question: id, answer: 'about 40%' })).error, false);
  assert.equal((await call('iso', 'check_inbox')).text, 'Nothing new.', 'held until approved');
  assert.ok((await call('main', 'answer_private', { question: id, answer: 'swapped' })).error, 'cannot be replaced while waiting');
  hub.decide(id, true);
  assert.throws(() => hub.decide(id, true));
  assert.match((await call('iso', 'check_inbox')).text, /about 40%/);

  const second = Number((await call('box2', 'ask_private', { question: 'q2', reason: 'r', agent: 'a' })).text.match(/\d+/)[0]);
  await call('main', 'answer_private', { question: second, answer: 'hidden value' });
  hub.decide(second, false);
  const reply = (await call('box2', 'check_inbox', { agent: 'a' })).text;
  assert.match(reply, /declined to share/);
  assert.doesNotMatch(reply, /hidden value/);
});

test('the hook announces a new item once per session, then stays quiet', async () => {
  await call('box1', 'send_message', { to: 'devbox-2', text: 'hook me' });
  const first = await hook('box2', 's1');
  assert.equal(first.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(first.hookSpecificOutput.additionalContext, /hook me/);
  assert.deepEqual(await hook('box2', 's1'), {});
  assert.doesNotMatch(JSON.stringify(await hook('box1', 's1')), /hook me/);
  const copilot = async () => (await fetch(`${base}/hook`, {
    method: 'POST', headers: { Authorization: `Bearer ${tokens.box2}` }, body: JSON.stringify({ sessionId: 's2', prompt: 'x' }),
  })).json();
  assert.match((await copilot()).additionalContext, /hook me/);
  assert.deepEqual(await copilot(), {});
});

test('bad tokens, browsers and foreign hosts are refused; revoking works without a restart', async () => {
  assert.equal((await get('/mcp', 'nope')).status, 401);
  assert.equal((await fetch(`${base}/mcp`)).status, 401);
  assert.equal((await get('/files?path=notes/plan.md', tokens.box1, { Origin: 'https://evil.example' })).status, 403);
  const token = cfg.addMachine(home, 'devbox-4');
  assert.equal((await get('/files?path=x', token)).status, 404);
  cfg.removeMachine(home, 'devbox-4');
  assert.equal((await get('/files?path=x', token)).status, 401);
});

test('20 parallel publishers lose nothing', async () => {
  await Promise.all(Array.from({ length: 20 }, (_, i) => call(i % 2 ? 'box1' : 'box2', 'publish_finding', { title: `parallel ${i}`, body: 'b' })));
  assert.equal((await call('main', 'search_findings', { query: 'parallel', limit: 50 })).text.match(/finding: parallel/g).length, 20);
});

const upload = (who, name, data) => fetch(`${base}/documents/${encodeURIComponent(name)}`,
  { method: 'PUT', headers: { Authorization: `Bearer ${tokens[who]}` }, body: data });
const number = (text) => Number(text.match(/\d+/)[0]);

test('a handover carries documents and a branch to one machine only', async () => {
  const bytes = Buffer.from([80, 75, 3, 4, 0, 255, 10, 13]);
  const doc = number(await (await upload('box1', 'Résumé of run (1).docx', bytes)).text());
  assert.equal((await get(`/documents/${doc}`, tokens.box2)).status, 404, 'not visible before it is handed over');
  assert.ok((await call('box2', 'hand_over', { title: 'steal', note: 'n', to: ['all'], uploads: [doc] })).error);
  const sent = await call('box1', 'hand_over', {
    title: 'Treatment B handover', note: 'Continue from step 3.', to: ['devbox-2'], uploads: [doc],
    texts: [{ name: 'handover.md', text: '# State\nwalrus threshold is 7' }],
    git: { repo: 'https://example.com/org/repo', branch: 'exp/treatment-b', commit: 'abc1234' },
  });
  assert.equal(sent.error, false, sent.text);

  const inbox = (await call('box2', 'check_inbox', { agent: 'h' })).text;
  assert.match(inbox, /branch exp\/treatment-b at abc1234/);
  assert.match(inbox, /Résumé of run \(1\)\.docx/);
  assert.deepEqual(Buffer.from(await (await get(`/documents/${doc}`, tokens.box2)).arrayBuffer()), bytes);
  assert.match((await call('box2', 'read_file', { path: `document:${doc}` })).text, /not plain text/);
  assert.match((await call('box2', 'read_file', { path: `document:${doc + 1}` })).text, /walrus threshold is 7/);
  assert.match((await call('box2', 'search_findings', { query: 'walrus' })).text, /Treatment B handover/);

  for (const who of ['main', 'iso']) {
    assert.equal((await get(`/documents/${doc}`, tokens[who])).status, 404);
    assert.ok((await call(who, 'read_file', { path: `document:${doc + 1}` })).error);
    assert.match((await call(who, 'search_findings', { query: 'walrus' })).text, /No matching/);
  }
  assert.ok((await call('box1', 'hand_over', { title: 't', note: 'n', to: ['all'], uploads: [doc] })).error, 'a document is handed over once');
});

test('handovers to everyone, and ones that must be refused', async () => {
  await call('box1', 'hand_over', { title: 'ibex plan', note: 'n', to: ['all'], texts: [{ name: 'plan.md', text: 'x' }] });
  for (const who of ['box2', 'main']) assert.match((await call(who, 'search_findings', { query: 'ibex' })).text, /plan\.md/);
  assert.match((await call('iso', 'search_findings', { query: 'ibex' })).text, /No matching/);
  const bad = [
    { to: ['all'] }, { to: ['devbox-3'], texts: [{ name: 'a.md', text: 'x' }] }, { to: ['devbox-9'], texts: [{ name: 'a.md', text: 'x' }] },
    { to: ['all'], texts: [{ name: '.env', text: 'x' }] }, { to: ['all'], uploads: [99999] },
    { to: ['all'], git: { repo: 'https://me:token@example.com/r', branch: 'b' } },
  ];
  for (const args of bad) assert.ok((await call('box1', 'hand_over', { title: 't', note: 'n', ...args })).error, JSON.stringify(args));
  assert.equal((await upload('box1', 'id_rsa', 'x')).status, 400);
});

test('document names cannot break out of a path or a quoted command', async () => {
  await call('box1', 'hand_over', { title: 'lemur', note: 'n', to: ['devbox-2'], texts: [{ name: '../../x"$(calc)`;&.md', text: 'x' }] });
  const line = (await call('box2', 'search_findings', { query: 'lemur' })).text.split('\n').find((l) => l.startsWith('- document:'));
  assert.doesNotMatch(line, /["$`;&/\\]/);
});

test('the log records every tool call, allowed or not, in a form a test can read', async () => {
  const store = openStore(home);
  const last = store.readLog({ limit: 1 }).at(-1).id;
  const { tools } = await clients.box1.listTools();
  const args = {
    read_file: { path: 'notes/plan.md' }, annotate: { file: 'notes/plan.md', note: 'n' }, publish_finding: { title: 't', body: 'b' },
    hand_over: { title: 't', note: 'n', to: ['main-pc'], texts: [{ name: 'a.md', text: 'x' }] }, send_message: { to: 'main-pc', text: 'x' },
    ask_private: { question: 'q', reason: 'r' }, answer_private: { question: 1, answer: 'x' },
  };
  for (const t of tools) await call('box1', t.name, { ...args[t.name], agent: 'auditor' });
  await call('box1', 'read_file', { agent: 'auditor' }).catch(() => {}); // invalid: no path
  await call('box1', 'no_such_tool', { agent: 'auditor' }).catch(() => {});
  await get('/mcp', 'wrong-token');

  const rows = store.readLog({ after: last, limit: 100 });
  store.close();
  assert.deepEqual(rows.map((r) => [r.machine, r.agent, r.action, r.allowed]), [
    ...tools.map((t) => ['devbox-1', 'auditor', t.name, t.name !== 'answer_private']),
    ['devbox-1', 'auditor', 'read_file', false], ['devbox-1', 'auditor', 'no_such_tool', false], [null, null, 'connect', false],
  ]);
  const handover = rows.find((r) => r.action === 'hand_over').item;
  await call('main', 'check_inbox', { agent: 'receiver' });
  const reader = openStore(home);
  assert.match(reader.readLog({ limit: 1 })[0].detail, new RegExp(`^items .*\\b${handover}\\b`));
  reader.close();
  assert.ok(rows.every((r) => r.allowed === (r.error === null) && Date.parse(r.at)));
});

test('Windows spellings that open another file are refused', () => {
  for (const p of ['.env.', '.env ', 'server.pem.', 'server.pem. .', 'plan.md:stream', '..', '.']) assert.ok(isUnsafePart(p, true), p);
  for (const p of ['plan.md', '.gitignore', 'my notes', 'v1.2']) assert.equal(isUnsafePart(p, true), false, p);
});

test('a rejected call is in the log before its reply arrives', async () => {
  const store = openStore(home);
  for (let i = 0; i < 20; i++) {
    const last = store.readLog({ limit: 1 })[0].id;
    await call('box1', 'read_file', { path: 7 }).catch(() => {});
    assert.equal(store.readLog({ after: last })[0]?.allowed, false);
  }
  store.close();
});

test('an invite is traded for a token once, and only for the machine it names', async () => {
  const join = (code) => fetch(`${base}/join`, { method: 'POST', body: code });
  const code = cfg.addInvite(home, 'devbox-7');
  cfg.addShare(home, 'early', notes, ['devbox-7']); // sharing with an invited machine works before it joins
  assert.equal((await join('WRONG-CODE')).status, 403);
  const joined = await (await join(code.toLowerCase().replaceAll('-', ' '))).json();
  assert.equal(joined.machine, 'devbox-7');
  assert.equal((await get('/files?path=early/plan.md', joined.token)).status, 200);
  assert.equal((await join(code)).status, 403, 'used twice');

  const replaced = cfg.addInvite(home, 'devbox-8');
  const cancelled = cfg.addInvite(home, 'devbox-8');
  assert.equal((await join(replaced)).status, 403, 'a newer invite replaces the old one');
  cfg.removeMachine(home, 'devbox-8');
  assert.equal((await join(cancelled)).status, 403, 'removing the machine cancels its invite');

  const late = cfg.addInvite(home, 'devbox-9');
  const config = cfg.loadConfig(home);
  for (const i of Object.values(config.invites)) i.expires = 1;
  cfg.saveConfig(home, config);
  assert.equal((await join(late)).status, 403, 'expired');
  assert.throws(() => cfg.addInvite(home, 'main-pc'));
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), new RegExp(code));
});

test('the built files match the source', async () => {
  const { connectScript } = await import('../src/setup-script.js');
  assert.equal(fs.readFileSync(new URL('../connect.ps1', import.meta.url), 'utf8'), connectScript());
});
