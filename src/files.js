// Read-only access to the folders the person shared. Nothing here writes to a shared file.
import fs from 'node:fs';
import path from 'node:path';

// Refused even inside a shared folder.
const SECRET = [
  /^\.env(\..*)?$/i, /^\.(ssh|git|aws|azure|gnupg|context-bridge)$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /\.(pem|key|pfx|p12|kdbx|ppk)$/i, /^\.(npmrc|netrc|git-credentials)$/i, /^credentials(\.json)?$/i,
];
const MAX_TEXT = 100_000;
export const isSecret = (rel) => rel.split(/[\\/]/).some((part) => SECRET.some((re) => re.test(part)));

const onWindows = process.platform === 'win32';
// The native version returns the name stored on disk, so a short name like SERVER~1.PEM cannot hide a secret file.
const realpath = fs.realpathSync.native;

/** Path parts that could reach something other than the name they show. */
export function isUnsafePart(part, windows = onWindows) {
  if (part === '..' || part.includes('\0')) return true;
  // Windows: ":" reaches alternate data streams or drives, and trailing dots and spaces are dropped on open.
  return windows && (part.includes(':') || /[. ]$/.test(part));
}

/** Resolves "share/sub/file" for a machine, or throws. The same error covers "missing" and "not allowed". */
export function resolveShared(config, machine, ref) {
  const denied = () => new Error(`"${ref}" does not exist or is not shared with ${machine}. Use list_files to see what is.`);
  const [name, ...rest] = String(ref).replaceAll('\\', '/').split('/').filter(Boolean);
  const share = Object.hasOwn(config.shares, name ?? '') ? config.shares[name] : null;
  if (!share || !(machine === config.main || share.machines.includes(machine))) throw denied();
  if (rest.some((p) => isUnsafePart(p))) throw denied();

  let real, root;
  try {
    root = realpath(share.path);
    real = realpath(path.join(root, ...rest));
  } catch {
    throw denied();
  }
  // Checked after resolving links, so a link cannot lead out of the share.
  const rel = path.relative(root, real);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw denied();
  if (isSecret(rel) || isSecret(rest.join('/')) || isSecret(path.basename(real))) throw denied();
  // Canonical name, so annotations made through different spellings land on one file.
  const canonical = [name, ...rel.split(path.sep).filter(Boolean)].join('/');
  return { real, ref: canonical, stat: fs.statSync(real) };
}

export function listFiles(config, machine, ref) {
  if (!ref) {
    return Object.entries(config.shares)
      .filter(([, s]) => machine === config.main || s.machines.includes(machine))
      .map(([name]) => ({ path: name, type: 'share' }));
  }
  const dir = resolveShared(config, machine, ref);
  if (dir.stat.isFile()) return [{ path: dir.ref, type: 'file', bytes: dir.stat.size }];
  const out = [];
  for (const entry of fs.readdirSync(dir.real)) {
    try {
      const f = resolveShared(config, machine, `${dir.ref}/${entry}`);
      out.push(f.stat.isDirectory()
        ? { path: f.ref, type: 'folder' }
        : { path: f.ref, type: 'file', bytes: f.stat.size, modified: f.stat.mtime.toISOString() });
    } catch { /* secret, broken link, or a link out of the share */ }
    if (out.length === 500) break;
  }
  return out;
}

/** Reads text by line range. Returns { binary: true } for files a model cannot read as text. */
export function readText(config, machine, ref, { offset = 1, limit = 2000 } = {}) {
  const f = resolveShared(config, machine, ref);
  if (!f.stat.isFile()) throw new Error(`"${f.ref}" is a folder. Use list_files.`);
  return readLines(f, { offset, limit });
}

export function readLines(f, { offset, limit }) {
  if (f.stat.size > 20_000_000) return { ref: f.ref, binary: true };
  const buf = fs.readFileSync(f.real);
  if (buf.subarray(0, 8192).includes(0)) return { ref: f.ref, binary: true };
  const lines = buf.toString('utf8').split(/\r?\n/);
  let end = offset - 1, size = 0;
  while (end < lines.length && end < offset - 1 + limit) {
    size += lines[end].length + 1;
    if (size > MAX_TEXT && end > offset - 1) break;
    end++;
  }
  return {
    ref: f.ref, text: lines.slice(offset - 1, end).join('\n').slice(0, MAX_TEXT),
    totalLines: lines.length, nextOffset: end < lines.length ? end + 1 : null,
  };
}
