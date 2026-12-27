// Findings, messages, annotations and the access log, in one SQLite file on the main PC.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DAY = 86_400_000;
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'finding';

export function openStore(home) {
  fs.mkdirSync(path.join(home, 'findings'), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(home, 'bridge.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
      kind TEXT NOT NULL,              -- finding | message | private_question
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
    CREATE TABLE IF NOT EXISTS log (at INTEGER, machine TEXT, action TEXT, detail TEXT, ok INTEGER);
    CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(title, body, evidence, tags);
  `);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const get = (sql, ...a) => db.prepare(sql).get(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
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
    log: (machine, action, detail, ok) =>
      run('INSERT INTO log VALUES (?,?,?,?,?)', Date.now(), machine, action, detail, ok ? 1 : 0),
    readLog: (n = 50) => all('SELECT * FROM log ORDER BY rowid DESC LIMIT ?', n),
    item: (id) => get('SELECT * FROM items WHERE id = ?', id),

    /** True if this machine sent the item or it was addressed to it. */
    canSee(id, machine, isolated) {
      return !!get(`SELECT 1 FROM items i WHERE i.id = :id AND (i.from_machine = :machine OR (${VISIBLE}))`,
        { id, machine, agent: null, isolated: isolated ? 1 : 0 });
    },

    add({ kind, machine, agent, title, body, evidence, confidence, tags = [], replyTo, to }) {
      const at = Date.now();
      const id = tx(() => {
        const { lastInsertRowid } = run(
          `INSERT INTO items (at,kind,from_machine,from_agent,title,body,evidence,confidence,tags,reply_to)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          at, kind, machine, agent, title, body, evidence ?? null, confidence ?? null, tags.join(', '), replyTo ?? null);
        for (const r of to) run('INSERT OR IGNORE INTO recipients VALUES (?,?,?)', lastInsertRowid, r.machine, r.agent);
        if (kind === 'finding') {
          run('INSERT INTO search (rowid,title,body,evidence,tags) VALUES (?,?,?,?,?)',
            lastInsertRowid, title, body, evidence ?? '', tags.join(' '));
        }
        return Number(lastInsertRowid);
      });
      if (kind === 'finding') {
        // Plain Markdown copy, so grep, QMD or Git can use findings without the hub.
        const meta = { id, date: new Date(at).toISOString(), from: `${machine}/${agent}`, confidence, tags };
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
          ORDER BY i.id ${includeRead ? 'DESC' : 'ASC'} LIMIT :limit`,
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

    search({ query, machine, isolated, limit = 10 }) {
      const scope = { machine, agent: null, isolated: isolated ? 1 : 0, limit };
      const from = `FROM items i ${query ? 'JOIN search s ON s.rowid = i.id' : ''}
        WHERE i.kind = 'finding' AND (i.from_machine = :machine OR (${VISIBLE}))`;
      if (!query) return all(`SELECT i.* ${from} ORDER BY i.id DESC LIMIT :limit`, scope);
      // Quote each word so punctuation in a query is never read as search syntax.
      const words = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
      if (!words.length) return [];
      return all(`SELECT i.* ${from} AND search MATCH :match ORDER BY bm25(search) LIMIT :limit`,
        { ...scope, match: words.map((w) => `"${w}"*`).join(' OR ') });
    },

    annotate: ({ target, line, machine, agent, note }) => Number(
      run('INSERT INTO annotations (at,target,line,machine,agent,note) VALUES (?,?,?,?,?,?)',
        Date.now(), target, line ?? null, machine, agent, note).lastInsertRowid),
    annotations: (target) => all('SELECT * FROM annotations WHERE target = ? ORDER BY line, id', target),
  };
}
