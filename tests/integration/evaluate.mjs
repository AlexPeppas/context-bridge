// Turns what the hub recorded into pass, fail or skip.
//
// Rule: a value read on one machine counts only if the hub's own records and the other
// machine's hash of it agree. What an agent says about itself is never evidence.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const sha = (data) => createHash('sha256').update(data).digest('hex');
const SCRIPT = 'itest-script';

export function evaluate({ db, id, machines, boxes, isolated, repo, expected, isolatedAnswer, simulated, hostname, documents }) {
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
  const value = (it) => /itest-value:([0-9a-f]{32})/.exec(it?.body ?? '')?.[1];
  const sentTo = (it, machine) => recipients.some((r) => r.item === it?.id && r.machine === machine);
  /** What `from` sent, and when `to` is given, only if it was addressed to that machine. */
  const item = (kind, from, to) => items.findLast((i) => i.title === `itest ${id} ${kind} ${from}` && i.from_machine === from && i.from_agent === SCRIPT && (!to || sentTo(i, to)));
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
  const got = (to, from) => rep(to).got?.[from] ?? {};
  // Every direction: main PC to devbox, devbox to main PC, and devbox to devbox.
  const pairs = machines.flatMap((a) => machines.filter((b) => b !== a).map((b) => [a, b]));
  const MAIN = machines[0].name;
  const short = (h) => (h ? h.slice(0, 12) : 'none');

  group = 'Machines';
  for (const n of [...machines.map((b) => b.name), isolated.name]) add(`${n} ran its script to the end`, !!reports[n], reports[n] ? `computer ${rep(n).computer}` : 'no final report reached the hub');
  const hosts = [...boxes.map((b) => b.name), ...(boxes.some((b) => b.name === isolated.host) ? [] : [isolated.name])];
  const computers = hosts.map((n) => rep(n).computer?.toLowerCase());
  const distinct = computers.every(Boolean) && new Set([...computers, hostname.toLowerCase()]).size === hosts.length + 1;
  const spread = `main PC ${hostname}; ${hosts.map((n) => `${n} = ${rep(n).computer ?? '?'}, port owned by ${rep(n).portOwner ?? '?'}`).join('; ')}`;
  if (simulated) skip('The main PC and devboxes are different computers, connected by a dev tunnel', `simulated run. ${spread}`);
  else add('The main PC and devboxes are different computers, connected by a dev tunnel', distinct && hosts.every((n) => /devtunnel/i.test(rep(n).portOwner ?? '')), spread);

  group = 'Files on the main PC';
  for (const { name } of machines) {
    const e = expected[name], r = rep(name);
    add(`${name} read its permitted text file`, r.permitted === sha(e.value) && logged(name, 'read_file', 'permitted.txt', true).length > 0,
      `hash of the random value: received ${short(r.permitted)}, stored ${short(sha(e.value))}. ${r.permitted ? '' : why(name, 'permitted')}`);
    add(`${name} downloaded a binary file unchanged`, r.dataSha === e.dataSha && logged(name, 'download', 'data.bin', true).length > 0,
      `SHA-256: received ${short(r.dataSha)}, stored ${short(e.dataSha)}. ${r.dataSha ? '' : why(name, 'data')}`);
    const other = machines.find((m) => m.name !== name).name;
    // The main PC may read every share, so it is tested only on the paths that nobody may read.
    const tries = [['read_file', `itest-${name}/../${other}/permitted.txt`], ['read_file', `itest-${name}/.env`],
      ...(name === MAIN ? [] : [['read_file', `itest-${other}/permitted.txt`], ['download', `itest-${other}/data.bin`]])];
    const missing = tries.filter(([a, d]) => !logged(name, a, d, false).length);
    const leaked = tries.filter(([a, d]) => logged(name, a, d, true).length);
    add(`${name} was refused files it may not read`, !missing.length && !leaked.length && r.refused === tries.length,
      `${tries.length - missing.length} of ${tries.length} attempts logged as refused, ${leaked.length} allowed; ${name} saw ${r.refused ?? 0} refusals`);
  }

  for (const [{ name: from }, { name: to }] of pairs) {
    group = `${from} to ${to}`;
    for (const kind of ['finding', 'message', 'broadcast']) {
      const it = item(kind, from, kind === 'broadcast' ? 'all' : to), v = value(it), received = got(to, from)[kind];
      add(`${kind[0].toUpperCase()}${kind.slice(1)} arrived`, !!v && wasRead(it, to, SCRIPT) && received === sha(v),
        it ? `item ${it.id}; hash sent ${short(sha(v ?? ''))}, received ${short(received)}. ${received ? '' : why(to, `${kind}-${from}`)}` : `${from} sent none: ${why(from, kind === 'message' ? 'send-message' : 'send-finding')}`);
    }
    const h = item('handover', from, to), d = docs.find((x) => x.item === h?.id && x.name === 'results.bin');
    const stored = d && docHash(d), received = got(to, from).document;
    add('Document arrived unchanged', !!stored && stored === rep(from).sentDocument && stored === received && logged(to, 'download', `document ${d.id} `, true).length > 0,
      d ? `document ${d.id}, ${d.bytes} bytes; SHA-256 sent ${short(rep(from).sentDocument)}, hub ${short(stored)}, received ${short(received)}. ${received ? '' : why(to, `document-${from}`)}` : `${from} sent none: ${why(from, 'send-document')}`);
    const title = `${to} fetched the Git branch that ${from} pushed and pointed to`;
    if (!repo) { skip(title, 'no --repo was given at setup'); continue; }
    const it = item('branch', from, to), commit = / at ([0-9a-f]{40,64})$/.exec(it?.git ?? '')?.[1], s = rep(from).gitSent, g = got(to, from).git;
    add(title, !!commit && s?.commit === commit && g?.commit === commit && !!s.value && s.value === g.value && wasRead(it, to, SCRIPT),
      it ? `${it.git}; commit fetched ${short(g?.commit)}; content hash pushed ${short(s?.value)}, fetched ${short(g?.value)}. ${g ? '' : why(to, `git-${from}`)}` : `${from} pushed none: ${why(from, 'send-git')}`);
  }

  group = 'Private questions to the main PC';
  for (const { name: from } of boxes) {
    const answer = expected[from].privateAnswer, q = item('question', from);
    const reply = items.find((x) => x.reply_to === q?.id && x.from_machine === MAIN);
    const bypass = log.some((l) => l.machine === MAIN && l.agent === 'itest-kit' && l.action === 'send_message' && l.detail === `-> ${from}` && !l.ok);
    const approved = log.find((l) => l.action === 'approve' && l.detail === `question ${q?.id}`);
    const polled = approved && log.filter((l) => l.machine === from && l.action === 'check_inbox' && l.at > q.at && l.at < approved.at).length;
    add(`${from} got its answer only after approval`, rep(from).answer === sha(answer) && !!approved && approved.item === reply?.id && polled > 0 && bypass,
      `hash of the answer: received ${short(rep(from).answer)}, sent ${short(sha(answer))}; ${from} checked ${polled ?? 0} times while it was held; skipping approval was ${bypass ? 'refused' : 'NOT refused'}. The test types the approval itself`);
  }

  group = 'Isolated box';
  {
    const n = isolated.name, r = rep(n);
    const answer = items.findLast((i) => i.from_machine === MAIN && sentTo(i, n) && value(i) === isolatedAnswer);
    add(`${n} got the reply to its own question`, !!answer && wasRead(answer, n, SCRIPT) && r.answer === sha(isolatedAnswer), `proves the box was connected. Hash received ${short(r.answer)}, sent ${short(sha(isolatedAnswer))}. ${r.answer ? '' : why(n, 'answer')}`);
    const got = reads.filter((x) => x.machine === n && x.item !== answer?.id).map((x) => x.item);
    const waiting = items.filter((i) => i.from_machine !== n && recipients.some((x) => x.item === i.id && x.machine === 'all')).length;
    add(`${n} received nothing else`, !!reports[n] && waiting > 0 && !got.length && r.otherItems === 0, `${waiting} broadcasts existed; the hub delivered ${got.length} other items; the box saw ${r.otherItems ?? '?'}, including by search and through hooks`);
    add(`Unasked messages and handovers to ${n} were refused`, logged(MAIN, 'send_message', `-> ${n}`, false).length > 0 && machines.every((b) => logged(b.name, 'hand_over', `-> ${n}`, false).length > 0 && !logged(b.name, 'hand_over', `-> ${n}`, true).length),
      `message refused to ${MAIN}; handovers refused to ${machines.filter((b) => logged(b.name, 'hand_over', `-> ${n}`, false).length).map((b) => b.name).join(', ') || 'no box'}`);
    add(`${n} could still publish`, !!item('finding', n), item('finding', n) ? `item ${item('finding', n).id}` : why(n, 'publish'));
  }

  // The scripts never touch agent-code.txt, never put the second code anywhere but in the agent's
  // instructions, and never use the agents' names. So these records can only come from the
  // agents' own tool calls, and a code can reach the other machine only through the bridge.
  group = 'Agents: what each one sends';
  const clients = {}, sent = {};
  for (const { name, harness } of machines) {
    const label = `${harness} on ${name}`, agent = `${harness}-agent`, e = expected[name];
    if (harness === 'none') { skip(`Agent on ${name}`, 'set to none'); continue; }
    const setupError = rep(name).errors?.setup;
    add(`${label}: the bridge's own setup script connected it`, !!reports[name] && !setupError, setupError ?? rep(name).agentVersion ?? why(name, 'agent'));
    const read = logged(name, 'read_file', 'agent-code.txt', true, agent);
    clients[name] = read.map((l) => l.client).find(Boolean);
    const fail = rep(name).errors?.['agent-send'] ?? rep(name).errors?.agent ?? '';
    add(`${label}: called read_file on the main PC`, read.length > 0, `${read.length} logged calls${clients[name] ? `, client ${clients[name]}` : ''}. ${read.length ? '' : fail}`);
    const others = machines.filter((m) => m.name !== name);
    const toAll = (x) => sentTo(x, 'all') || others.every((o) => sentTo(x, o.name));
    const mine = items.filter((x) => x.from_machine === name && x.from_agent === agent);
    const f = mine.find((x) => x.kind === 'finding' && x.body.includes(e.code) && toAll(x));
    add(`${label}: called publish_finding with the code it read`, !!f, f ? `item ${f.id} holds the random code` : `no finding by ${agent} to ${others.map((o) => o.name).join(', ')} holds the code. ${fail}`);
    let localCode, doc;
    for (const x of docs.filter((d) => mine.some((h) => h.id === d.item && h.kind === 'handover' && toAll(h)))) {
      let text = '';
      try { text = fs.readFileSync(path.join(documents, String(x.id)), 'utf8'); } catch { /* no such document */ }
      const found = (text.match(/\d{4,5}-\d{4,5}-\d{4,5}/g) ?? []).find((c) => sha(c) === rep(name).localCode);
      if (found) { localCode = found; doc = x; }
    }
    add(`${label}: called hand_over with a code that existed only on ${name}`, !!doc, doc ? `document ${doc.id} holds it` : `no document by ${agent} holds the code. ${fail}`);
    sent[name] = { finding: f, doc, localCode };
  }

  group = 'Agents: what each one receives';
  for (const [{ name: from, harness }, { name: to, harness: toHarness }] of pairs) {
    const title = `${toHarness} on ${to}: got both codes from ${harness} on ${from}, and sent them back`;
    if (harness === 'none' || toHarness === 'none') { skip(`Agents from ${from} to ${to}`, 'an agent is set to none'); continue; }
    const { finding, doc, localCode } = sent[from], toAgent = `${toHarness}-agent`;
    const back = localCode && items.find((x) => x.from_machine === to && x.from_agent === toAgent && x.kind === 'message' && sentTo(x, from) && x.body.includes(expected[from].code) && x.body.includes(localCode));
    const direct = logged(to, 'read_file', `itest-${from}/agent-`, true).length;
    add(title, !!back && !direct && wasRead(finding, to, toAgent) && logged(to, 'read_file', `document:${doc.id}`, true, toAgent).length > 0,
      back ? `item ${back.id}; ${to} opened the original file ${direct} times` : `no message by ${toAgent} to ${from} holds both codes. ${rep(to).errors?.['agent-receive'] ?? ''}`);
  }
  for (const { name, harness } of machines) {
    if (harness === 'none' || machines.every((m) => m.name === name || m.harness === 'none')) continue;
    // Setup scripts also call the hook address, to see if the hub answers, but without a session.
    const told = all("SELECT * FROM notices WHERE machine = ? AND session <> ''", name).length;
    add(`${harness} on ${name}: a session was told about a new item without asking`, told > 0, `${told} sessions received a notice through the agent's hook`);
  }
  if (new Set(machines.map((b) => b.harness).filter((h) => h !== 'none')).size > 1) {
    add('Different agents took part, by the client name each call carried', new Set(Object.values(clients).filter(Boolean).map((c) => c.split('/')[0])).size > 1, Object.entries(clients).map(([n, c]) => `${n}: ${c ?? 'none'}`).join('; ') || 'none recorded');
  }
  return checks;
}
