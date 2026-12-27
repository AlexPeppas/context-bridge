// Shared by the smoke and integration tests. Node 22.13+ only, nothing to install.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// node:sqlite prints an "experimental" notice; keep every other warning.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.warn(w); });
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

export const isWindows = process.platform === 'win32';
export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One machine's connection to the hub: raw MCP over HTTP, as a harness sends it, plus the file endpoints. */
export class Machine {
  #id = 0;
  constructor(name, base, token) { Object.assign(this, { name, base, token }); }

  fetch(route, options = {}) {
    return fetch(this.base + route, {
      signal: AbortSignal.timeout(30_000), ...options, headers: { Authorization: `Bearer ${this.token}`, ...options.headers },
    });
  }

  async rpc(method, params = {}) {
    const res = await this.fetch('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.#id, method, params }),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`${method} got HTTP ${res.status}: ${body.slice(0, 200)}`);
    const reply = JSON.parse(body);
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result;
  }

  initialize() {
    return this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bridge-test', version: '1' } });
  }

  /** Calls a tool and returns { text, refused }. */
  async try(name, args = {}) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    return { text: r.content.map((c) => c.text).join('\n'), refused: !!r.isError };
  }

  /** Calls a tool that must succeed and returns its text. */
  async call(name, args) {
    const { text, refused } = await this.try(name, args);
    if (refused) throw new Error(`${name} was refused for ${this.name}: ${text}`);
    return text;
  }
}

/** Read-only view of what the hub itself recorded. */
export class Evidence {
  constructor(home) {
    this.home = home;
    this.db = new DatabaseSync(path.join(home, 'bridge.db'), { readOnly: true });
    this.db.exec('PRAGMA busy_timeout = 5000');
  }
  close() { this.db.close(); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  /** Position in the access log. Pass it to log() to see only later rows. */
  mark() { return this.all('SELECT coalesce(max(rowid), 0) AS n FROM log')[0].n; }
  log(since = 0) { return this.all('SELECT rowid AS n, * FROM log WHERE rowid > ? ORDER BY rowid', since); }
  items(text) { return this.all('SELECT * FROM items WHERE instr(title, ?) OR instr(body, ?) ORDER BY id', text, text); }
  wasRead(item, machine) { return this.all('SELECT 1 FROM reads WHERE item = ? AND machine = ?', item, machine).length > 0; }
  documentHash(id) { return sha256(fs.readFileSync(path.join(this.home, 'documents', String(id)))); }
}

// ---- Live agents ----

/** Finds a command on PATH, including .cmd shims on Windows. */
export function findCommand(name) {
  const r = spawnSync(isWindows ? 'where.exe' : 'which', [name], { encoding: 'utf8' });
  const found = (r.stdout ?? '').split(/\r?\n/).filter(Boolean);
  return (isWindows ? found.find((f) => /\.(exe|cmd|bat)$/i.test(f)) : found[0]) ?? null;
}

const SERVER = 'context-bridge';
export const agents = {
  claude: (config, prompt, tools) => ({
    args: ['-p', '--mcp-config', config, '--strict-mcp-config', '--no-session-persistence',
      '--allowedTools', tools.map((t) => `mcp__${SERVER}__${t}`).join(',')],
    stdin: prompt,
  }),
  copilot: (config, prompt) => ({
    args: ['-p', prompt, '--additional-mcp-config', `@${config}`, '--allow-tool', SERVER, '--no-ask-user', '--silent'],
    stdin: '',
  }),
};

/**
 * Runs one prompt in a real agent that is connected to the hub as `machine`.
 * The connection is passed for this run only; the user's own harness config is not changed.
 * `prompt` must be one line without double quotes or percent signs, because .cmd shims go through cmd.exe.
 */
export function runAgent(kind, { machine, prompt, tools, dir, timeout = 240_000 }) {
  const command = findCommand(kind);
  if (!command) return Promise.resolve({ code: null, output: `${kind} is not on PATH` });
  if (/["%\r\n]/.test(prompt)) throw new Error('Prompt has characters that cmd.exe would change.');
  const cwd = path.join(dir, `${kind}-${machine.name}`);
  fs.mkdirSync(cwd, { recursive: true });
  const config = path.join(dir, `${kind}-${machine.name}.json`);
  // alwaysLoad makes `claude -p` connect before the first turn. Otherwise a quick agent can start without the tools.
  const extra = kind === 'claude' ? { alwaysLoad: true } : { tools: ['*'] };
  fs.writeFileSync(config, JSON.stringify({
    mcpServers: { [SERVER]: { type: 'http', url: `${machine.base}/mcp`, headers: { Authorization: `Bearer ${machine.token}` }, ...extra } },
  }), { mode: 0o600 });
  const { args, stdin } = agents[kind](config, prompt, tools);
  const shell = isWindows && /\.(cmd|bat)$/i.test(command);
  // A company proxy must not get calls meant for the hub on this machine.
  const noProxy = [process.env.NO_PROXY ?? process.env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  const env = { ...process.env, NO_PROXY: noProxy, ...(isWindows ? {} : { no_proxy: noProxy }) };
  const quote = (s) => `"${s}"`;
  return new Promise((resolve) => {
    const child = spawn(shell ? quote(command) : command, shell ? args.map(quote) : args, { cwd, env, shell, windowsHide: true });
    let output = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { output += d; });
    const timer = setTimeout(() => {
      output += `\nStopped after ${timeout / 1000} s.`;
      // Killing a .cmd shim alone would leave the agent itself running.
      if (isWindows) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']); else child.kill();
    }, timeout);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, output: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output: output.trim() }); });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}
