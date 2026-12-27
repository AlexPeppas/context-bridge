// Config lives in one JSON file on the main PC. The hub re-reads it on every request,
// so adding a share or revoking a machine takes effect without a restart.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const defaultHome = () =>
  process.env.CONTEXT_BRIDGE_HOME || path.join(os.homedir(), '.context-bridge');

const file = (home) => path.join(home, 'config.json');
const hash = (token) => createHash('sha256').update(token).digest('hex');
export const validName = (name) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(name) && name !== 'all';

export function loadConfig(home) {
  try {
    return JSON.parse(fs.readFileSync(file(home), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`No bridge here yet. Run "init" first (looked in ${home}).`);
    throw e;
  }
}

export function saveConfig(home, config) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = `${file(home)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file(home));
}

export function initConfig(home, { main = 'main-pc', port = 8787 } = {}) {
  if (fs.existsSync(file(home))) throw new Error(`A bridge already exists in ${home}.`);
  saveConfig(home, { port, main, machines: {}, shares: {} });
  return addMachine(home, main);
}

/** Creates a machine (or replaces its token) and returns the token. Only the hash is kept. */
export function addMachine(home, name, { isolated = false } = {}) {
  if (!validName(name)) throw new Error('Machine names use a-z, 0-9 and "-", and cannot be "all".');
  const config = loadConfig(home);
  const token = randomBytes(32).toString('base64url');
  config.machines[name] = { tokenHash: hash(token), isolated };
  saveConfig(home, config);
  return token;
}

export function removeMachine(home, name) {
  const config = loadConfig(home);
  if (name === config.main) throw new Error('The main PC cannot be removed.');
  if (!config.machines[name]) throw new Error(`No machine named ${name}.`);
  delete config.machines[name];
  for (const share of Object.values(config.shares)) {
    share.machines = share.machines.filter((m) => m !== name);
  }
  saveConfig(home, config);
}

export function addShare(home, name, target, machines) {
  if (!validName(name)) throw new Error('Share names use a-z, 0-9 and "-".');
  const config = loadConfig(home);
  if (!machines?.length) throw new Error('Say which machines may read it: --machines devbox-1,devbox-2');
  for (const m of machines) if (!config.machines[m]) throw new Error(`No machine named ${m}.`);
  config.shares[name] = { path: fs.realpathSync.native(path.resolve(target)), machines };
  saveConfig(home, config);
}

export function removeShare(home, name) {
  const config = loadConfig(home);
  if (!config.shares[name]) throw new Error(`No share named ${name}.`);
  delete config.shares[name];
  saveConfig(home, config);
}

/** Returns the machine name a token belongs to, or null. */
export function authenticate(config, header) {
  const token = /^Bearer (\S+)$/.exec(header ?? '')?.[1];
  if (!token) return null;
  const given = Buffer.from(hash(token), 'hex');
  for (const [name, m] of Object.entries(config.machines)) {
    if (timingSafeEqual(given, Buffer.from(m.tokenHash, 'hex'))) return name;
  }
  return null;
}
