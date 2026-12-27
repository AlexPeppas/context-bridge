#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import * as cfg from './config.js';
import { startHub } from './hub.js';
import { setupScript } from './setup-script.js';
import { openStore } from './store.js';

// node:sqlite still prints an "experimental" notice on every start; keep every other warning.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.warn(w); });

const HELP = `Context bridge. Run these on the main PC.

  init [--name main-pc] [--port 8787]            create the bridge
  hub                                            run it (leave this open)
  add-machine <name> [--isolated]                add a devbox, or give it a new token
  remove-machine <name>                          revoke a devbox
  share <name> <folder or file> --machines a,b   let those machines read it
  unshare <name>
  status                                         machines and shares
  log                                            who read or sent what`;

const { positionals: [command, ...args], values } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: 'string' }, port: { type: 'string' }, machines: { type: 'string' },
    isolated: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  },
});
const home = cfg.defaultHome();

function writeSetup(name, token) {
  const dir = path.join(home, 'setup');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${name}.ps1`);
  fs.writeFileSync(file, setupScript({ name, token, port: cfg.loadConfig(home).port }), { mode: 0o600 });
  console.log(`Setup script for ${name}: ${file}\nRun it once on ${name}, then delete it. It contains that machine's token.`);
}
const need = (value, what) => { if (!value) throw new Error(`Missing ${what}.\n\n${HELP}`); return value; };

const commands = {
  init() {
    const name = values.name ?? 'main-pc';
    const port = Number(values.port ?? 8787);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be 1-65535.');
    writeSetup(name, cfg.initConfig(home, { main: name, port }));
  },
  async hub() {
    const { port } = await startHub(home);
    console.log(`Context bridge hub on http://127.0.0.1:${port} (this PC only; devboxes arrive through the dev tunnel).`);
  },
  'add-machine'() {
    const name = need(args[0], 'machine name');
    writeSetup(name, cfg.addMachine(home, name, { isolated: !!values.isolated }));
  },
  'remove-machine'() { cfg.removeMachine(home, need(args[0], 'machine name')); console.log(`Revoked ${args[0]}.`); },
  share() {
    const machines = (values.machines ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    cfg.addShare(home, need(args[0], 'share name'), need(args[1], 'folder'), machines);
    console.log(`Shared "${args[0]}" read-only with ${machines.join(', ')}.`);
  },
  unshare() { cfg.removeShare(home, need(args[0], 'share name')); console.log(`Stopped sharing ${args[0]}.`); },
  status() {
    const c = cfg.loadConfig(home);
    console.log('Machines:');
    for (const [n, m] of Object.entries(c.machines)) console.log(`  ${n}${n === c.main ? ' (main)' : ''}${m.isolated ? ' (isolated)' : ''}`);
    console.log('Shares:');
    for (const [n, s] of Object.entries(c.shares)) console.log(`  ${n}: ${s.path} -> ${s.machines.join(', ') || 'main only'}`);
  },
  log() {
    cfg.loadConfig(home);
    const store = openStore(home);
    for (const r of store.readLog().reverse()) {
      console.log(`${new Date(r.at).toLocaleString()}  ${r.machine}  ${r.action}  ${r.detail}${r.ok ? '' : '  REFUSED'}`);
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
