#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import * as cfg from './config.js';
import { startHub } from './hub.js';
import { setupScript } from './setup-script.js';
import { openStore } from './store.js';
import pkg from '../package.json' with { type: 'json' };

// node:sqlite still prints an "experimental" notice on every start; keep every other warning.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.warn(w); });

const HELP = `Context bridge. Run these on the main PC.

  init [--name main-pc] [--port 8787]            create the bridge
  hub                                            run it (leave this open)
  invite <name> [--isolated] [--json]            print a one-time install command for a devbox
  add-machine <name> [--isolated] [--json]       add a devbox by hand, or give it a new token
                                                 (--json also prints the token, for tests)
  remove-machine <name>                          revoke a devbox
  share <name> <folder or file> --machines a,b   let those machines read it
  unshare <name>
  status [--json]                                machines, invites and shares
  set-tunnel <id>                                the dev tunnel that invites point to
  log [--json] [--after <id>] [--limit 50]       who called what, and whether it was allowed

In the hub window: pending, approve <question>, deny <question>`;

const { positionals: [command, ...args], values } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: 'string' }, port: { type: 'string' }, machines: { type: 'string' },
    isolated: { type: 'boolean' }, json: { type: 'boolean' }, after: { type: 'string' }, limit: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});
const home = cfg.defaultHome();

function writeSetup(name, token) {
  const dir = path.join(home, 'setup');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${name}.ps1`);
  fs.writeFileSync(file, setupScript({ name, token, port: cfg.loadConfig(home).port }), { mode: 0o600 });
  if (values.json) return console.log(JSON.stringify({ machine: name, token, script: file }));
  console.log(`Setup script for ${name}: ${file}\nRun it once on ${name}, then delete it. It contains that machine's token.`);
}
/** Other machines wrote this text, so drop control characters that could redraw the window. */
const plain = (s) => String(s).replace(/[^\P{C}\n\t]/gu, '');
const count = (value, name) => {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`--${name} must be a whole number.`);
  return Number(value);
};
const need = (value, what) => { if (!value) throw new Error(`Missing ${what}.\n\n${HELP}`); return value; };

const commands = {
  init() {
    const name = values.name ?? 'main-pc';
    const port = Number(values.port ?? 8787);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be 1-65535.');
    writeSetup(name, cfg.initConfig(home, { main: name, port }));
  },
  async hub() {
    const showPending = () => {
      const waiting = hub.pending();
      if (!waiting.length) console.log('Nothing is waiting for approval.');
      for (const q of waiting) {
        console.log(`\n=== ${plain(q.from_machine)}/${plain(q.from_agent)} asks (question ${q.id}) ===\n${plain(q.body)}\n`
          + `--- Proposed answer from ${plain(q.answered_by)} ---\n${plain(q.answer)}\n--- Type "approve ${q.id}" to send it, or "deny ${q.id}" ---`);
      }
    };
    const hub = await startHub(home, { onPending: () => showPending() });
    console.log(`Context bridge hub on http://127.0.0.1:${hub.port} (this PC only; devboxes arrive through the dev tunnel).`);
    if (hub.pending().length) showPending();
    // Approval is typed here and nowhere else, so an agent cannot give it through a tool or this CLI.
    createInterface({ input: process.stdin }).on('line', (line) => {
      const [word, id] = line.trim().split(/\s+/);
      try {
        if (word === 'pending') showPending();
        else if ((word === 'approve' || word === 'deny') && /^\d+$/.test(id ?? '')) {
          hub.decide(Number(id), word === 'approve');
          console.log(`Question ${id}: ${word === 'approve' ? 'answer sent' : 'declined'}.`);
        } else if (word) console.log('Commands: pending, approve <question>, deny <question>');
      } catch (e) { console.log(e.message); }
    });
  },
  'add-machine'() {
    const name = need(args[0], 'machine name');
    writeSetup(name, cfg.addMachine(home, name, { isolated: !!values.isolated }));
  },
  invite() {
    const name = need(args[0], 'machine name');
    const { tunnel, port } = cfg.loadConfig(home);
    if (!tunnel) throw new Error('No dev tunnel yet. Run install.ps1 main first.');
    const invite = `${cfg.addInvite(home, name, { isolated: !!values.isolated })}@${tunnel}:${port}`;
    const command = `powershell -ExecutionPolicy Bypass -File .\\install.ps1 devbox -Invite ${invite}`;
    if (values.json) return console.log(JSON.stringify({ machine: name, invite, command }));
    console.log(`Give this to an agent on ${name}, or run the command there yourself. The invite works once, for 24 hours.

Clone ${pkg.repository} (or pull it if it is already there). From that folder, run:
${command}
If it prints ACTION NEEDED, show me that text and wait for me. When it says the machine is ready, tell me to restart open agent sessions.`);
  },
  'set-tunnel'() { cfg.setTunnel(home, need(args[0], 'tunnel ID')); },
  'remove-machine'() { cfg.removeMachine(home, need(args[0], 'machine name')); console.log(`Revoked ${args[0]}.`); },
  share() {
    const machines = (values.machines ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    cfg.addShare(home, need(args[0], 'share name'), need(args[1], 'folder'), machines);
    console.log(`Shared "${args[0]}" read-only with ${machines.join(', ')}.`);
  },
  unshare() { cfg.removeShare(home, need(args[0], 'share name')); console.log(`Stopped sharing ${args[0]}.`); },
  status() {
    const c = cfg.loadConfig(home);
    const invited = Object.values(c.invites ?? {}).filter((i) => i.expires > Date.now()).map((i) => i.machine);
    if (values.json) {
      return console.log(JSON.stringify({
        main: c.main, port: c.port, tunnel: c.tunnel ?? null, invited, shares: c.shares,
        machines: Object.entries(c.machines).map(([name, m]) => ({ name, isolated: !!m.isolated })),
      }));
    }
    console.log(`Tunnel: ${c.tunnel ?? 'none'}\nInvited, not joined: ${invited.join(', ') || 'none'}\nMachines:`);
    for (const [n, m] of Object.entries(c.machines)) console.log(`  ${n}${n === c.main ? ' (main)' : ''}${m.isolated ? ' (isolated)' : ''}`);
    console.log('Shares:');
    for (const [n, s] of Object.entries(c.shares)) console.log(`  ${n}: ${s.path} -> ${s.machines.join(', ') || 'main only'}`);
  },
  log() {
    cfg.loadConfig(home);
    const store = openStore(home);
    for (const r of store.readLog({ after: count(values.after, 'after'), limit: count(values.limit, 'limit') })) {
      console.log(values.json ? JSON.stringify(r)
        : plain(`${new Date(r.at).toLocaleString()}  ${r.machine ?? 'unknown'}${r.agent ? `/${r.agent}` : ''}  ${r.action}  ${r.detail}${r.allowed ? '' : `  REFUSED: ${r.error}`}`));
    }
    store.close();
  },
};

try {
  if (values.help || !command) console.log(HELP);
  else if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command "${command}".\n\n${HELP}`);
  else await commands[command]();
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
