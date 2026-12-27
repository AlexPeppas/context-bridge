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
  const invites = Object.entries(config.invites ?? {});
  config.invites = Object.fromEntries(invites.filter(([, i]) => i.machine !== name));
  if (!config.machines[name] && Object.keys(config.invites).length === invites.length) throw new Error(`No machine named ${name}.`);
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
  const invited = Object.values(config.invites ?? {}).map((i) => i.machine);
  for (const m of machines) if (!config.machines[m] && !invited.includes(m)) throw new Error(`No machine named ${m}.`);
  config.shares[name] = { path: fs.realpathSync.native(path.resolve(target)), machines };
  saveConfig(home, config);
}

export function removeShare(home, name) {
  const config = loadConfig(home);
  if (!config.shares[name]) throw new Error(`No share named ${name}.`);
  delete config.shares[name];
  saveConfig(home, config);
}

const INVITE_HOURS = 24;
const inviteHash = (code) => hash(String(code).toUpperCase().replace(/[^A-Z0-9]/g, ''));

/** Creates a one-time code that lets a devbox fetch its own token through the tunnel. Only the hash is kept. */
export function addInvite(home, name, { isolated = false } = {}) {
  if (!validName(name)) throw new Error('Machine names use a-z, 0-9 and "-", and cannot be "all".');
  const config = loadConfig(home);
  if (name === config.main) throw new Error('The main PC does not need an invite.');
  // 80 random bits in letters and digits that are not easily confused.
  const alphabet = 'ABCDEFGHJKMNPQRSTVWXYZ0123456789';
  const code = [...randomBytes(16)].map((b) => alphabet[b % 32]).join('').replace(/(.{4})(?=.)/g, '$1-');
  config.invites = Object.fromEntries(Object.entries(config.invites ?? {}).filter(([, i]) => i.machine !== name && i.expires > Date.now()));
  config.invites[inviteHash(code)] = { machine: name, isolated, expires: Date.now() + INVITE_HOURS * 3_600_000 };
  saveConfig(home, config);
  return code;
}

/** Trades an invite code for the machine's token, once. Returns null for an unknown, used or expired code. */
export function redeemInvite(home, code) {
  const config = loadConfig(home);
  const key = inviteHash(code);
  const invite = Object.hasOwn(config.invites ?? {}, key) ? config.invites[key] : null;
  if (!invite) return null;
  delete config.invites[key];
  saveConfig(home, config);
  if (invite.expires < Date.now()) return null;
  return { machine: invite.machine, token: addMachine(home, invite.machine, { isolated: invite.isolated }) };
}

export function setTunnel(home, tunnel) {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{1,80}$/.test(tunnel)) throw new Error('That is not a tunnel ID.');
  saveConfig(home, { ...loadConfig(home), tunnel });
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
