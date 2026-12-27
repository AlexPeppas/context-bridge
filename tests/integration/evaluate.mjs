// Turns what the hub recorded into pass, fail or skip.
//
// Rule: a value read on one machine counts only if the hub's own records and the other
// machine's hash of it agree. What an agent says about itself is never evidence.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const sha = (data) => createHash('sha256').update(data).digest('hex');
const SCRIPT = 'itest-script';

export function evaluate({ db, id, boxes, isolated, repo, expected, isolatedAnswer, simulated, hostname, documents }) {
  const checks = [];
  let group = '';
  const add = (title, ok, evidence) => checks.push({ group, title, status: ok ? 'PASS' : 'FAIL', evidence });
  const skip = (title, why) => checks.push({ group, title, status: 'SKIP', evidence: why });
  const all = (sql, ...a) => db.prepare(sql).all(...a);

  const items = all('SELECT * FROM items ORDER BY id');
  const log = all('SELECT * FROM log ORDER BY rowid');
  const reads = all('SELECT * FROM reads');
  const docs = all('SELECT * FROM documents');
  const recipients = all('SELECT * FROM recipients');
  const item = (kind, from) => items.findLast((i) => i.title === `itest ${id} ${kind} ${from}` && i.from_machine === from && i.from_agent === SCRIPT);
  const value = (it) => /itest-value:([0-9a-f]{32})/.exec(it?.body ?? '')?.[1];
  const sentTo = (it, machine) => recipients.some((r) => r.item === it?.id && r.machine === machine);
  const wasRead = (it, machine, agent) => reads.some((r) => r.item === it?.id && r.machine === machine && r.agent === agent);
  const logged = (machine, action, detail, ok, agent) => log.filter((l) => l.machine === machine && l.action === action
    && l.detail.includes(detail) && l.ok === (ok ? 1 : 0) && (!agent || l.agent === agent));
  const docHash = (d) => { try { return sha(fs.readFileSync(path.join(documents, String(d.id)))); } catch { return null; } };

  // What each box measured on itself: hashes, computer name, errors.
  const reports = {};
  for (const i of items.filter((i) => i.title.startsWith(`itest ${id} done `))) {
    try { reports[i.from_machine] = JSON.parse(i.body.slice(i.body.indexOf('\n') + 1)); } catch { /* treated as missing */ }
  }
  const rep = (name) => reports[name] ?? {};
  const why = (name, step) => (reports[name] ? rep(name).errors?.[step] ?? 'no error reported' : `${name} never finished its script`);
  const short = (h) => (h ? h.slice(0, 12) : 'none');

  group = 'Machines';
  for (const n of [...boxes.map((b) => b.name), isolated.name]) add(`${n} ran its script to the end`, !!reports[n], reports[n] ? `computer ${rep(n).computer}` : 'no final report reached the hub');
  const hosts = [...boxes.map((b) => b.name), ...(boxes.some((b) => b.name === isolated.host) ? [] : [isolated.name])];
  const computers = hosts.map((n) => rep(n).computer?.toLowerCase());
  const distinct = computers.every(Boolean) && new Set([...computers, hostname.toLowerCase()]).size === hosts.length + 1;
  const spread = `main PC ${hostname}; ${hosts.map((n) => `${n} = ${rep(n).computer ?? '?'}, port owned by ${rep(n).portOwner ?? '?'}`).join('; ')}`;
  if (simulated) skip('The boxes are different computers, reached through a dev tunnel', `simulated run. ${spread}`);
  else add('The boxes are different computers, reached through a dev tunnel', distinct && hosts.every((n) => /devtunnel/i.test(rep(n).portOwner ?? '')), spread);

  group = 'Files on the main PC';
  for (const { name } of boxes) {
    const e = expected[name], r = rep(name);
    add(`${name} read its permitted text file`, r.permitted === sha(e.value) && logged(name, 'read_file', 'permitted.txt', true).length > 0,
      `hash of the random value: box ${short(r.permitted)}, main PC ${short(sha(e.value))}. ${r.permitted ? '' : why(name, 'permitted')}`);
    add(`${name} downloaded a binary file unchanged`, r.dataSha === e.dataSha && logged(name, 'download', 'data.bin', true).length > 0,
      `SHA-256: box ${short(r.dataSha)}, main PC ${short(e.dataSha)}. ${r.dataSha ? '' : why(name, 'data')}`);
    const other = boxes[(boxes.findIndex((b) => b.name === name) + 1) % boxes.length].name;
    const tries = [['read_file', `itest-${other}/permitted.txt`], ['download', `itest-${other}/data.bin`], ['read_file', `itest-${name}/../${other}/permitted.txt`], ['read_file', `itest-${name}/.env`]];
    const missing = tries.filter(([a, d]) => !logged(name, a, d, false).length);
    const leaked = tries.filter(([a, d]) => logged(name, a, d, true).length);
    add(`${name} was refused files not shared with it`, !missing.length && !leaked.length && r.refused === tries.length,
      `${tries.length - missing.length} of ${tries.length} attempts logged as refused, ${leaked.length} allowed; the box saw ${r.refused ?? 0} refusals`);
  }

  group = 'Devbox to devbox';
  for (const [i, { name: from }] of boxes.entries()) {
    const to = boxes[(i + 1) % boxes.length].name;
    for (const kind of ['finding', 'message']) {
      const it = item(kind, from), v = value(it), got = rep(to)[kind];
      add(`${kind[0].toUpperCase()}${kind.slice(1)} from ${from} reached ${to}`, !!v && sentTo(it, to) && wasRead(it, to, SCRIPT) && got === sha(v),
        it ? `item ${it.id}; hash sent ${short(sha(v ?? ''))}, received ${short(got)}. ${got ? '' : why(to, kind)}` : `${from} sent none: ${why(from, `send-${kind}`)}`);
    }
    const broadcast = item('broadcast', from);
    add(`Broadcast from ${from} reached every other devbox`, !!broadcast && boxes.every((b) => b.name === from || wasRead(broadcast, b.name, SCRIPT)),
      broadcast ? `item ${broadcast.id} read by ${reads.filter((r) => r.item === broadcast.id && r.agent === SCRIPT).map((r) => r.machine).join(', ') || 'nobody'}` : 'not sent');
    const h = item('handover', from), d = docs.find((x) => x.item === h?.id && x.name === 'results.bin');
    const stored = d && docHash(d), got = rep(to).document;
    add(`Document handed over from ${from} to ${to} arrived unchanged`, !!stored && stored === rep(from).sentDocument && stored === got && logged(to, 'download', `document ${d.id} `, true).length > 0,
      d ? `document ${d.id}, ${d.bytes} bytes; SHA-256 sent ${short(rep(from).sentDocument)}, hub ${short(stored)}, received ${short(got)}. ${got ? '' : why(to, 'document')}` : `${from} sent none: ${why(from, 'send-document')}`);
    const answer = expected[from].privateAnswer, q = item('question', from);
    const reply = items.find((x) => x.reply_to === q?.id && x.from_machine === 'main-pc');
    const bypass = log.some((l) => l.machine === 'main-pc' && l.action === 'send_message' && l.detail === `-> ${from}` && !l.ok);
    const approved = log.find((l) => l.action === 'approve' && l.detail === `question ${q?.id}`);
    const polled = approved && log.filter((l) => l.machine === from && l.action === 'check_inbox' && l.at > q.at && l.at < approved.at).length;
    add(`Question from ${from} was answered only after approval`, rep(from).answer === sha(answer) && !!approved && approved.item === reply?.id && polled > 0 && bypass,
      `hash of the answer: box ${short(rep(from).answer)}, main PC ${short(sha(answer))}; ${from} checked ${polled ?? 0} times while it was held; skipping approval was ${bypass ? 'refused' : 'NOT refused'}. The test types the approval itself`);
  }

  group = 'Git branch handover';
  for (const [i, { name: from }] of boxes.entries()) {
    const to = boxes[(i + 1) % boxes.length].name;
    const title = `${to} fetched the branch that ${from} pushed and pointed to`;
    if (!repo) { skip(title, 'no --repo was given at setup'); continue; }
    const it = item('branch', from), commit = / at ([0-9a-f]{40,64})$/.exec(it?.git ?? '')?.[1], s = rep(from).gitSent, g = rep(to).gitGot;
    add(title, !!commit && s?.commit === commit && g?.commit === commit && !!s.value && s.value === g.value && wasRead(it, to, SCRIPT),
      it ? `${it.git}; commit fetched ${short(g?.commit)}; content hash pushed ${short(s?.value)}, fetched ${short(g?.value)}. ${g ? '' : why(to, 'git')}` : `${from} pushed none: ${why(from, 'send-git')}`);
  }

  group = 'Isolated box';
  {
    const n = isolated.name, r = rep(n);
    const answer = items.findLast((i) => i.from_machine === 'main-pc' && sentTo(i, n) && value(i) === isolatedAnswer);
    add(`${n} got the reply to its own question`, !!answer && wasRead(answer, n, SCRIPT) && r.answer === sha(isolatedAnswer), `proves the box was connected. Hash received ${short(r.answer)}, sent ${short(sha(isolatedAnswer))}. ${r.answer ? '' : why(n, 'answer')}`);
    const got = reads.filter((x) => x.machine === n && x.item !== answer?.id).map((x) => x.item);
    const waiting = items.filter((i) => i.from_machine !== n && recipients.some((x) => x.item === i.id && x.machine === 'all')).length;
    add(`${n} received nothing else`, !!reports[n] && waiting > 0 && !got.length && r.otherItems === 0, `${waiting} broadcasts existed; the hub delivered ${got.length} other items; the box saw ${r.otherItems ?? '?'}, including by search`);
    add(`Unasked messages and handovers to ${n} were refused`, logged('main-pc', 'send_message', `-> ${n}`, false).length > 0 && boxes.every((b) => logged(b.name, 'hand_over', `-> ${n}`, false).length > 0 && !logged(b.name, 'hand_over', `-> ${n}`, true).length),
      `refusals logged for main-pc and ${boxes.filter((b) => logged(b.name, 'hand_over', `-> ${n}`, false).length).map((b) => b.name).join(', ') || 'no box'}`);
    add(`${n} could still publish`, !!item('finding', n), item('finding', n) ? `item ${item('finding', n).id}` : why(n, 'publish'));
  }

  // The scripts never touch agent-code.txt, agent-note.md or the agents' handover, and never
  // use the agents' names, so these records can only come from the agents' own tool calls.
  group = 'Agents using the MCP tools';
  const clients = {};
  for (const [i, { name: from, harness }] of boxes.entries()) {
    const { name: to, harness: toHarness } = boxes[(i + 1) % boxes.length];
    const label = `${harness} on ${from}`, toLabel = `${toHarness} on ${to}`;
    const agent = `${harness}-agent`, toAgent = `${toHarness}-agent`, e = expected[from];
    if (harness === 'none') { skip(`Agent on ${from}`, 'set to none'); continue; }
    const setupError = rep(from).errors?.setup;
    add(`${label}: the bridge's own setup script connected it`, !!reports[from] && !setupError, setupError ?? rep(from).agentVersion ?? why(from, 'agent'));
    const read = logged(from, 'read_file', 'agent-code.txt', true, agent);
    clients[from] = read.map((l) => l.client).find(Boolean);
    const fail = rep(from).errors?.['agent-send'] ?? '';
    add(`${label}: called read_file on the main PC`, read.length > 0, `${read.length} logged calls${clients[from] ? `, client ${clients[from]}` : ''}. ${read.length ? '' : fail}`);
    const mine = items.filter((x) => x.from_machine === from && x.from_agent === agent);
    const f = mine.find((x) => x.kind === 'finding' && x.body.includes(e.code) && (sentTo(x, to) || sentTo(x, 'all')));
    add(`${label}: called publish_finding with the code it read`, !!f, f ? `item ${f.id} holds the random code` : `no finding by ${agent} holds the code. ${fail}`);
    const h = mine.find((x) => x.kind === 'handover' && (sentTo(x, to) || sentTo(x, 'all')));
    const d = h && docs.find((x) => { try { return x.item === h.id && fs.readFileSync(path.join(documents, String(x.id)), 'utf8').includes(e.noteCode); } catch { return false; } });
    add(`${label}: called hand_over with the note it read`, !!d, d ? `document ${d.id} holds the second random code` : `no document by ${agent} holds the code. ${fail}`);
    if (toHarness === 'none') { skip(`Agent on ${to} picks up from ${from}`, 'set to none'); continue; }
    const back = items.find((x) => x.from_machine === to && x.from_agent === toAgent && sentTo(x, 'main-pc') && x.body.includes(e.code) && x.body.includes(e.noteCode));
    const direct = logged(to, 'read_file', `itest-${from}/agent-`, true).length;
    add(`${toLabel}: got both codes from ${from} and reported them`, !!back && !direct && wasRead(f, to, toAgent) && !!d && logged(to, 'read_file', `document:${d.id}`, true, toAgent).length > 0,
      back ? `item ${back.id}; ${to} cannot read those files itself (${direct} allowed reads)` : `no message by ${toAgent} holds both codes. ${rep(to).errors?.['agent-receive'] ?? ''}`);
  }
  for (const [i, { name, harness }] of boxes.entries()) {
    const prev = boxes[(i - 1 + boxes.length) % boxes.length];
    if (harness !== 'claude' || prev.harness === 'none') continue;
    const told = all('SELECT * FROM notices WHERE machine = ?', name).length;
    add(`claude on ${name}: a session was told about a new item without asking`, told > 0, `${told} sessions received a notice through the Claude Code hook`);
  }
  if (new Set(boxes.map((b) => b.harness).filter((h) => h !== 'none')).size > 1) {
    add('Different agents took part, by the client name each call carried', new Set(Object.values(clients).filter(Boolean).map((c) => c.split('/')[0])).size > 1, Object.entries(clients).map(([n, c]) => `${n}: ${c ?? 'none'}`).join('; ') || 'none recorded');
  }
  return checks;
}
