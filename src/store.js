// Findings, messages, annotations and the access log, in one SQLite file on the main PC.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isSecret } from './files.js';
import { keywords } from './hints.js';

const DAY = 86_400_000;
const INDEXED_TEXT = 200_000; // bytes of each document that search covers

/** Keeps a document name safe to use as a file name and inside a quoted shell argument. */
export function documentName(raw) {
  const name = String(raw).split(/[\\/]/).pop().replace(/[^\p{L}\p{N} ._()+-]/gu, '_').slice(-150).replace(/^[-\s]+|[.\s]+$/g, '');
  if (!name) throw new Error('The document needs a file name.');
  if (isSecret(name)) throw new Error(`${name} looks like a secret, so it was not accepted.`);
  return name;
}
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'finding';

export function openStore(home) {
  for (const dir of ['findings', 'documents']) fs.mkdirSync(path.join(home, dir), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(home, 'bridge.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
      kind TEXT NOT NULL,              -- finding | handover | message | private_question
      from_machine TEXT NOT NULL, from_agent TEXT NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL, evidence TEXT, confidence TEXT, tags TEXT,
      reply_to INTEGER REFERENCES items(id));
    CREATE TABLE IF NOT EXISTS recipients (item INTEGER, machine TEXT, agent TEXT, PRIMARY KEY (item, machine, agent));
    CREATE TABLE IF NOT EXISTS reads (item INTEGER, machine TEXT, agent TEXT, at INTEGER, PRIMARY KEY (item, machine, agent));
    CREATE TABLE IF NOT EXISTS notices (machine TEXT, session TEXT, last INTEGER, PRIMARY KEY (machine, session));
    CREATE TABLE IF NOT EXISTS annotations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, target TEXT, line INTEGER,
      machine TEXT, agent TEXT, note TEXT);
    CREATE INDEX IF NOT EXISTS by_target ON annotations(target);
    -- Answers wait here, outside items, so nothing can deliver one before the person approves it.
    CREATE TABLE IF NOT EXISTS answers (
      question INTEGER PRIMARY KEY REFERENCES items(id), status TEXT NOT NULL, -- pending | approved | denied
      agent TEXT, answer TEXT, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS log (at INTEGER, machine TEXT, action TEXT, detail TEXT, ok INTEGER);
    -- item is NULL between uploading a document and handing it over.
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT, item INTEGER REFERENCES items(id),
      machine TEXT NOT NULL, name TEXT NOT NULL, bytes INTEGER NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS by_item ON documents(item);
    CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(title, body, evidence, tags);
    -- Matches word stems, for hints. Hinted findings are kept per session so that each is shown once.
    CREATE VIRTUAL TABLE IF NOT EXISTS hint_index USING fts5(title, body, tags, tokenize = 'porter unicode61');
    CREATE TABLE IF NOT EXISTS hints (machine TEXT, session TEXT, item INTEGER, at INTEGER, PRIMARY KEY (machine, session, item));
  `);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const get = (sql, ...a) => db.prepare(sql).get(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  // Columns added after the first version.
  for (const [table, column, type] of [['items', 'git', 'TEXT'], ['log', 'agent', 'TEXT'], ['log', 'item', 'INTEGER'], ['log', 'error', 'TEXT'], ['log', 'client', 'TEXT']]) {
    if (!all(`PRAGMA table_info(${table})`).some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  // Findings published before this version, or by a version without hints.
  db.exec(`INSERT INTO hint_index (rowid, title, body, tags) SELECT id, title, body, coalesce(tags, '') FROM items
    WHERE kind IN ('finding', 'handover') AND id NOT IN (SELECT rowid FROM hint_index)`);
  const documentPath = (id) => path.join(home, 'documents', String(id));
  const documentText = (id) => {
    const fd = fs.openSync(documentPath(id), 'r');
    try {
      const buf = Buffer.alloc(INDEXED_TEXT);
      const text = buf.subarray(0, fs.readSync(fd, buf, 0, INDEXED_TEXT, 0));
      return text.includes(0) ? '' : text.toString('utf8');
    } finally { fs.closeSync(fd); }
  };
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  // A recipient of machine "all" is a broadcast; an empty agent means anyone on that machine.
  // An isolated machine gets only replies to things it sent itself.
  const VISIBLE = `EXISTS (SELECT 1 FROM recipients r WHERE r.item = i.id
      AND r.machine IN ('all', :machine) AND (:agent IS NULL OR r.agent IN ('', :agent)))
    AND (:isolated = 0 OR EXISTS (SELECT 1 FROM items p WHERE p.id = i.reply_to AND p.from_machine = :machine))`;

  return {
    close: () => db.close(),
    log: ({ machine = null, agent = null, action, detail = '', item = null, error = null, client = null }) =>
      run('INSERT INTO log (at,machine,agent,action,detail,item,ok,error,client) VALUES (?,?,?,?,?,?,?,?,?)',
        Date.now(), machine, agent, action, detail, item, error === null ? 1 : 0, error, client),
    /** Oldest first: the latest `limit` entries, or the first `limit` after an id. */
    readLog({ after, limit = 50 } = {}) {
      const rows = after === undefined
        ? all('SELECT rowid AS id, * FROM log ORDER BY rowid DESC LIMIT ?', limit).reverse()
        : all('SELECT rowid AS id, * FROM log WHERE rowid > ? ORDER BY rowid LIMIT ?', after, limit);
      return rows.map((r) => ({
        id: r.id, at: new Date(r.at).toISOString(), machine: r.machine, agent: r.agent, action: r.action,
        detail: r.detail, item: r.item, allowed: !!r.ok, error: r.error, client: r.client,
      }));
    },
    item: (id) => get('SELECT * FROM items WHERE id = ?', id),

    /** True if this machine sent the item or it was addressed to it. */
    canSee(id, machine, isolated) {
      return !!get(`SELECT 1 FROM items i WHERE i.id = :id AND (i.from_machine = :machine OR (${VISIBLE}))`,
        { id, machine, agent: null, isolated: isolated ? 1 : 0 });
    },

    add({ kind, machine, agent, title, body, evidence, confidence, tags = [], replyTo, to, git, documents = [] }) {
      const at = Date.now();
      const id = tx(() => {
        const { lastInsertRowid } = run(
          `INSERT INTO items (at,kind,from_machine,from_agent,title,body,evidence,confidence,tags,reply_to,git)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          at, kind, machine, agent, title, body, evidence ?? null, confidence ?? null, tags.join(', '), replyTo ?? null, git ?? null);
        for (const r of to) run('INSERT OR IGNORE INTO recipients VALUES (?,?,?)', lastInsertRowid, r.machine, r.agent);
        for (const doc of documents) {
          const { changes } = run('UPDATE documents SET item = ? WHERE id = ? AND machine = ? AND item IS NULL', lastInsertRowid, doc, machine);
          if (!changes) throw new Error(`No uploaded document ${doc} from ${machine} is waiting to be handed over.`);
        }
        if (kind === 'finding' || kind === 'handover') {
          const docs = documents.map((d) => `${get('SELECT name FROM documents WHERE id = ?', d).name}\n${documentText(d)}`);
          run('INSERT INTO search (rowid,title,body,evidence,tags) VALUES (?,?,?,?,?)',
            lastInsertRowid, title, body, [evidence, git, ...docs].filter(Boolean).join('\n'), tags.join(' '));
          run('INSERT INTO hint_index (rowid,title,body,tags) VALUES (?,?,?,?)', lastInsertRowid, title, body, tags.join(' '));
        }
        return Number(lastInsertRowid);
      });
      if (kind === 'finding' || kind === 'handover') {
        // Plain Markdown copy, so grep, QMD or Git can use findings without the hub.
        const meta = { id, date: new Date(at).toISOString(), from: `${machine}/${agent}`, confidence, tags, git, documents: documents.length ? documents : undefined };
        const head = Object.entries(meta).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
        fs.writeFileSync(path.join(home, 'findings', `${String(id).padStart(5, '0')}-${slug(title)}.md`),
          `---\n${head.join('\n')}\n---\n\n# ${title}\n\n${body}\n${evidence ? `\n## Evidence\n\n${evidence}\n` : ''}`);
      }
      return id;
    },

    inbox({ machine, agent, isolated, includeRead = false, limit = 20 }) {
      return tx(() => {
        const rows = all(`SELECT * FROM items i WHERE ${VISIBLE}
            AND NOT (i.from_machine = :machine AND i.from_agent = :agent) AND i.at > :since
            AND (:includeRead = 1 OR NOT EXISTS
              (SELECT 1 FROM reads d WHERE d.item = i.id AND d.machine = :machine AND d.agent = :agent))
          ORDER BY i.id DESC LIMIT :limit`,
        { machine, agent, isolated: isolated ? 1 : 0, since: Date.now() - 14 * DAY, includeRead: includeRead ? 1 : 0, limit: limit + 1 });
        const more = rows.length > limit;
        const page = rows.slice(0, limit);
        for (const r of page) run('INSERT OR IGNORE INTO reads VALUES (?,?,?,?)', r.id, machine, agent, Date.now());
        return { items: page, more };
      });
    },

    /** Items this session has not been told about yet and nobody on the machine has read. */
    notices({ machine, session, isolated }) {
      return tx(() => {
        const last = get('SELECT last FROM notices WHERE machine = ? AND session = ?', machine, session)?.last ?? 0;
        const rows = all(`SELECT * FROM items i WHERE ${VISIBLE} AND i.id > :last AND i.at > :since
            AND i.from_machine <> :machine
            AND NOT EXISTS (SELECT 1 FROM reads d WHERE d.item = i.id AND d.machine = :machine)
          ORDER BY i.id`,
        { machine, agent: null, isolated: isolated ? 1 : 0, last, since: Date.now() - DAY });
        if (rows.length) run('INSERT OR REPLACE INTO notices VALUES (?,?,?)', machine, session, rows.at(-1).id);
        return rows;
      });
    },

    /** The latest findings and handovers from other machines. */
    recent({ machine, limit }) {
      return all(`SELECT i.* FROM items i WHERE i.kind IN ('finding', 'handover') AND i.from_machine <> :machine AND ${VISIBLE}
        ORDER BY i.id DESC LIMIT :limit`, { machine, agent: null, isolated: 0, limit });
    },
    /**
     * Other machines' findings that share at least two distinctive words with the text, one of them in the title or tags.
     * Each is returned once per session. `skip` holds ids the session is being told about anyway.
     */
    hints({ machine, session, text, skip = [], limit = 2 }) {
      const words = keywords(text);
      if (words.length < 2) return [];
      const total = get('SELECT count(*) AS n FROM hint_index').n;
      const common = Math.max(3, total * 0.05);
      const scores = new Map();
      const matching = db.prepare("SELECT rowid AS id FROM hint_index WHERE hint_index MATCH ?");
      for (const word of words) {
        const ids = matching.all(`"${word}"`).map((r) => r.id);
        if (!ids.length || ids.length > common) continue;
        const inTitle = new Set(matching.all(`{title tags} : "${word}"`).map((r) => r.id));
        const weight = Math.log(1 + total / ids.length);
        for (const id of ids) {
          const s = scores.get(id) ?? { words: 0, title: false, score: 0 };
          s.words++;
          s.title ||= inTitle.has(id);
          s.score += inTitle.has(id) ? 2 * weight : weight;
          scores.set(id, s);
        }
      }
      const ranked = [...scores].filter(([id, s]) => s.words > 1 && s.title && !skip.includes(id)).sort((a, b) => b[1].score - a[1].score);
      if (!ranked.length) return [];
      return tx(() => {
        run('DELETE FROM hints WHERE at < ?', Date.now() - 30 * DAY);
        const rows = [];
        for (const [id] of ranked) {
          const row = get(`SELECT i.* FROM items i WHERE i.id = :id AND i.from_machine <> :machine AND ${VISIBLE}
            AND NOT EXISTS (SELECT 1 FROM hints h WHERE h.machine = :machine AND h.session = :session AND h.item = i.id)`,
          { id, machine, session, agent: null, isolated: 0 });
          if (row) rows.push(row);
          if (rows.length === limit) break;
        }
        for (const r of rows) run('INSERT INTO hints VALUES (?,?,?,?)', machine, session, r.id, Date.now());
        return rows;
      });
    },
    search({ query, machine, isolated, limit = 10 }) {
      const scope = { machine, agent: null, isolated: isolated ? 1 : 0, limit };
      const from = `FROM items i ${query ? 'JOIN search s ON s.rowid = i.id' : ''}
        WHERE i.kind IN ('finding', 'handover') AND (i.from_machine = :machine OR (${VISIBLE}))`;
      if (!query) return all(`SELECT i.* ${from} ORDER BY i.id DESC LIMIT :limit`, scope);
      // Quote each word so punctuation in a query is never read as search syntax.
      const words = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
      if (!words.length) return [];
      return all(`SELECT i.* ${from} AND search MATCH :match ORDER BY bm25(search) LIMIT :limit`,
        { ...scope, match: words.map((w) => `"${w}"*`).join(' OR ') });
    },

    /** Registers a file already on disk (it is moved in) and returns its id. */
    addDocument({ machine, name, file }) {
      for (const old of all('SELECT id FROM documents WHERE item IS NULL AND at < ?', Date.now() - DAY)) {
        run('DELETE FROM documents WHERE id = ?', old.id);
        fs.rmSync(documentPath(old.id), { force: true });
      }
      return tx(() => {
        const id = Number(run('INSERT INTO documents (machine,name,bytes,at) VALUES (?,?,?,?)',
          machine, documentName(name), fs.statSync(file).size, Date.now()).lastInsertRowid);
        fs.renameSync(file, documentPath(id));
        return id;
      });
    },
    answerState: (question) => get('SELECT * FROM answers WHERE question = ?', question),
    holdAnswer: ({ question, agent, answer }) =>
      run("INSERT INTO answers VALUES (?, 'pending', ?, ?, ?)", question, agent, answer, Date.now()),
    pendingAnswers: () => all(`SELECT i.*, a.answer, a.agent AS answered_by FROM answers a JOIN items i ON i.id = a.question
      WHERE a.status = 'pending' ORDER BY a.at`),
    closeQuestion: (question, status) => run(`INSERT INTO answers (question, status, at) VALUES (?, ?, ?)
      ON CONFLICT (question) DO UPDATE SET status = excluded.status, at = excluded.at`, question, status, Date.now()),
    documents: (item) => all('SELECT * FROM documents WHERE item = ? ORDER BY id', item),
    /** The document if this machine may see its handover, otherwise null. */
    document(id, machine, isolated) {
      const doc = get('SELECT * FROM documents WHERE id = ?', id);
      if (!doc || !(doc.item ? this.canSee(doc.item, machine, isolated) : doc.machine === machine)) return null;
      return { ...doc, file: documentPath(doc.id) };
    },
    tempFile: () => path.join(home, 'documents', `upload-${randomUUID()}.tmp`),

    annotate: ({ target, line, machine, agent, note }) => Number(
      run('INSERT INTO annotations (at,target,line,machine,agent,note) VALUES (?,?,?,?,?,?)',
        Date.now(), target, line ?? null, machine, agent, note).lastInsertRowid),
    annotations: (target) => all('SELECT * FROM annotations WHERE target = ? ORDER BY line, id', target),
  };
}
