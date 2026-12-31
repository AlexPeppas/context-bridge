//! Findings, messages, annotations and the access log, in one SQLite file on the main PC.
use std::{collections::{BTreeMap, HashMap}, fs, io::{Read, Write}, path::{Path, PathBuf}, sync::{LazyLock, Mutex, MutexGuard}};

use anyhow::{Result, bail, ensure};
use chrono::{DateTime, SecondsFormat, Utc};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, Row, Transaction, TransactionBehavior, named_params, params};
use serde::Serialize;

use crate::{config::{now, private_dir, private_file, random_bytes}, files::is_secret, hints::keywords};

const DAY: i64 = 86_400_000;
const INBOX_DAYS: i64 = 14;
const INBOX_PAGE: usize = 20;
/// Bytes of each document that search covers.
const INDEXED_TEXT: u64 = 200_000;

/// A recipient of machine "all" is a broadcast; an empty agent means anyone on that machine.
/// An isolated machine gets only replies to things it sent itself.
const VISIBLE: &str = "EXISTS (SELECT 1 FROM recipients r WHERE r.item = i.id
    AND r.machine IN ('all', :machine) AND (:agent IS NULL OR r.agent IN ('', :agent)))
  AND (:isolated = 0 OR EXISTS (SELECT 1 FROM items p WHERE p.id = i.reply_to AND p.from_machine = :machine))";

pub struct Store {
    home: PathBuf,
    db: Mutex<Connection>,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind { Finding, Handover, Message, PrivateQuestion }

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Finding => "finding",
            Kind::Handover => "handover",
            Kind::Message => "message",
            Kind::PrivateQuestion => "private_question",
        }
    }
    /// Findings and handovers stay searchable and can be annotated.
    pub fn is_kept(self) -> bool {
        matches!(self, Kind::Finding | Kind::Handover)
    }
}

pub struct Item {
    pub id: i64,
    pub at: i64,
    pub kind: Kind,
    pub from_machine: String,
    pub from_agent: String,
    pub title: String,
    pub body: String,
    pub evidence: Option<String>,
    pub confidence: Option<String>,
    pub tags: Option<String>,
    pub reply_to: Option<i64>,
    pub git: Option<String>,
}

impl Item {
    fn from_row(row: &Row) -> rusqlite::Result<Self> {
        let kind: String = row.get("kind")?;
        Ok(Item {
            id: row.get("id")?,
            at: row.get("at")?,
            kind: match kind.as_str() {
                "finding" => Kind::Finding,
                "handover" => Kind::Handover,
                "private_question" => Kind::PrivateQuestion,
                _ => Kind::Message,
            },
            from_machine: row.get("from_machine")?,
            from_agent: row.get("from_agent")?,
            title: row.get("title")?,
            body: row.get("body")?,
            evidence: row.get("evidence")?,
            confidence: row.get("confidence")?,
            tags: row.get("tags")?,
            reply_to: row.get("reply_to")?,
            git: row.get("git")?,
        })
    }
}

/// Who is asking, and whether that machine runs an isolated experiment.
#[derive(Clone, Copy)]
pub struct Reader<'a> {
    pub machine: &'a str,
    pub isolated: bool,
}

pub struct Recipient { pub machine: String, pub agent: String }

pub struct NewItem<'a> {
    pub kind: Kind,
    pub machine: &'a str,
    pub agent: &'a str,
    pub title: &'a str,
    pub body: &'a str,
    pub to: &'a [Recipient],
    pub evidence: Option<&'a str>,
    pub confidence: Option<&'a str>,
    pub tags: &'a [String],
    pub reply_to: Option<i64>,
    pub git: Option<&'a str>,
    /// Ids of documents this machine uploaded and has not handed over yet.
    pub documents: &'a [i64],
}

impl<'a> NewItem<'a> {
    pub fn new(kind: Kind, machine: &'a str, agent: &'a str, title: &'a str, body: &'a str, to: &'a [Recipient]) -> Self {
        NewItem { kind, machine, agent, title, body, to, evidence: None, confidence: None, tags: &[], reply_to: None, git: None, documents: &[] }
    }
}

/// One item as the status page lists it.
pub struct Listed { pub item: Item, pub to: Vec<String>, pub read_by: Vec<serde_json::Value>, pub files: Vec<String> }
pub struct Document { pub id: i64, pub name: String, pub bytes: i64, pub item: Option<i64>, pub file: PathBuf }
pub struct Annotation { pub at: i64, pub line: Option<i64>, pub machine: String, pub agent: String, pub note: String }
pub struct PendingAnswer { pub question: Item, pub answer: String, pub answered_by: String }
pub struct AnswerState { pub status: String, pub agent: Option<String>, pub answer: Option<String> }

#[derive(Default, Clone)]
pub struct LogEntry<'a> {
    pub machine: Option<&'a str>,
    pub agent: Option<&'a str>,
    pub action: &'a str,
    pub detail: &'a str,
    pub item: Option<i64>,
    pub error: Option<&'a str>,
    pub client: Option<&'a str>,
}

#[derive(Serialize)]
pub struct LogRow {
    pub id: i64,
    pub at: String,
    pub machine: Option<String>,
    pub agent: Option<String>,
    pub action: String,
    pub detail: String,
    pub item: Option<i64>,
    pub allowed: bool,
    pub error: Option<String>,
    pub client: Option<String>,
}

/// Deletes the file when dropped, unless it was moved away.
pub struct TempFile(pub PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Keeps a document name safe to use as a file name and inside a quoted shell argument.
pub fn document_name(raw: &str) -> Result<String> {
    static OTHER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N} ._()+-]").unwrap());
    let last = raw.rsplit(['/', '\\']).next().unwrap_or_default();
    let safe = OTHER.replace_all(last, "_");
    let skip = safe.chars().count().saturating_sub(150);
    let tail: String = safe.chars().skip(skip).collect();
    let name = tail.trim_start_matches(['-', ' ']).trim_end_matches(['.', ' ']);
    ensure!(!name.is_empty(), "The document needs a file name.");
    ensure!(!is_secret(name), "{name} looks like a secret, so it was not accepted.");
    Ok(name.into())
}

fn slug(title: &str) -> String {
    let words: Vec<_> = title.to_lowercase().split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).map(String::from).collect();
    let mut slug = words.join("-");
    slug.truncate(50);
    if slug.is_empty() { "finding".into() } else { slug }
}

fn is_visible(db: &Connection, id: i64, reader: Reader) -> rusqlite::Result<bool> {
    db.query_row(
        &format!("SELECT EXISTS (SELECT 1 FROM items i WHERE i.id = :id AND (i.from_machine = :machine OR ({VISIBLE})))"),
        named_params! {":id": id, ":machine": reader.machine, ":agent": None::<&str>, ":isolated": reader.isolated},
        |r| r.get(0),
    )
}

impl Store {
    pub fn open(home: &Path) -> Result<Self> {
        for dir in ["findings", "documents"] {
            private_dir(&home.join(dir))?;
        }
        let db = Connection::open(home.join("bridge.db"))?;
        db.execute_batch(
            "PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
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
            CREATE TABLE IF NOT EXISTS hints (machine TEXT, session TEXT, item INTEGER, at INTEGER, PRIMARY KEY (machine, session, item));",
        )?;
        // Columns added after the first version. Databases from the JavaScript version open unchanged.
        for (table, column, kind) in
            [("items", "git", "TEXT"), ("log", "agent", "TEXT"), ("log", "item", "INTEGER"), ("log", "error", "TEXT"), ("log", "client", "TEXT")]
        {
            if !db.column_exists(None, table, column)? {
                db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {kind}"))?;
            }
        }
        // Findings published before this version, or by a version without hints.
        db.execute_batch(
            "INSERT INTO hint_index (rowid, title, body, tags) SELECT id, title, body, coalesce(tags, '') FROM items
               WHERE kind IN ('finding', 'handover') AND id NOT IN (SELECT rowid FROM hint_index)",
        )?;
        Ok(Store { home: home.into(), db: Mutex::new(db) })
    }

    fn db(&self) -> MutexGuard<'_, Connection> {
        // A panic elsewhere rolls its transaction back, so the connection stays usable.
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn write<T>(&self, work: impl FnOnce(&Transaction) -> Result<T>) -> Result<T> {
        let mut db = self.db();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = work(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    fn document_path(&self, id: i64) -> PathBuf {
        self.home.join("documents").join(id.to_string())
    }

    // ---- access log ----

    pub fn log(&self, e: LogEntry) -> Result<()> {
        self.db().execute(
            "INSERT INTO log (at,machine,agent,action,detail,item,ok,error,client) VALUES (?,?,?,?,?,?,?,?,?)",
            params![now(), e.machine, e.agent, e.action, e.detail, e.item, e.error.is_none(), e.error, e.client],
        )?;
        Ok(())
    }

    /// Oldest first: the latest `limit` entries, or the first `limit` after an id.
    pub fn read_log(&self, after: Option<i64>, limit: usize) -> Result<Vec<LogRow>> {
        let db = self.db();
        let order = if after.is_some() { "ASC" } else { "DESC" };
        let mut query = db.prepare(&format!("SELECT rowid AS id, * FROM log WHERE rowid > ? ORDER BY rowid {order} LIMIT ?"))?;
        let mut rows = query
            .query_map(params![after.unwrap_or(0), limit as i64], |r| {
                Ok(LogRow {
                    id: r.get("id")?,
                    at: iso(r.get("at")?),
                    machine: r.get("machine")?,
                    agent: r.get("agent")?,
                    action: r.get("action")?,
                    detail: r.get::<_, Option<String>>("detail")?.unwrap_or_default(),
                    item: r.get("item")?,
                    allowed: r.get("ok")?,
                    error: r.get("error")?,
                    client: r.get("client")?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if after.is_none() {
            rows.reverse();
        }
        Ok(rows)
    }

    // ---- items ----

    pub fn item(&self, id: i64) -> Result<Option<Item>> {
        Ok(self.db().query_row("SELECT * FROM items WHERE id = ?", [id], Item::from_row).optional()?)
    }

    /// The item, if this machine sent it or it was addressed to it.
    pub fn visible_item(&self, id: i64, reader: Reader) -> Result<Option<Item>> {
        if !is_visible(&self.db(), id, reader)? {
            return Ok(None);
        }
        self.item(id)
    }

    pub fn add(&self, new: NewItem) -> Result<i64> {
        let at = now();
        let tags = new.tags.join(", ");
        let mut names = Vec::new();
        let id = self.write(|tx| {
            tx.execute(
                "INSERT INTO items (at,kind,from_machine,from_agent,title,body,evidence,confidence,tags,reply_to,git) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                params![at, new.kind.name(), new.machine, new.agent, new.title, new.body, new.evidence, new.confidence, tags, new.reply_to, new.git],
            )?;
            let id = tx.last_insert_rowid();
            for r in new.to {
                tx.execute("INSERT OR IGNORE INTO recipients VALUES (?,?,?)", params![id, r.machine, r.agent])?;
            }
            let mut indexed: Vec<String> = [new.evidence, new.git].into_iter().flatten().map(String::from).collect();
            for doc in new.documents {
                let name: Option<String> = tx
                    .query_row("UPDATE documents SET item = ? WHERE id = ? AND machine = ? AND item IS NULL RETURNING name", params![id, doc, new.machine], |r| r.get(0))
                    .optional()?;
                let Some(name) = name else { bail!("No uploaded document {doc} from {} is waiting to be handed over.", new.machine) };
                indexed.push(format!("{name}\n{}", self.document_text(*doc)?));
                names.push(name);
            }
            if new.kind.is_kept() {
                tx.execute(
                    "INSERT INTO search (rowid,title,body,evidence,tags) VALUES (?,?,?,?,?)",
                    params![id, new.title, new.body, indexed.join("\n"), new.tags.join(" ")],
                )?;
                tx.execute(
                    "INSERT INTO hint_index (rowid,title,body,tags) VALUES (?,?,?,?)",
                    params![id, new.title, new.body, new.tags.join(" ")],
                )?;
            }
            Ok(id)
        })?;
        if new.kind.is_kept() {
            self.write_markdown(id, at, &new, &names)?;
        }
        Ok(id)
    }

    /// A plain Markdown copy, so grep, QMD or Git can use findings without the hub.
    fn write_markdown(&self, id: i64, at: i64, new: &NewItem, documents: &[String]) -> Result<()> {
        let text = |s: &str| serde_json::to_string(s);
        let mut head = vec![format!("id: {id}"), format!("date: {}", text(&iso(at))?), format!("from: {}", text(&format!("{}/{}", new.machine, new.agent))?)];
        for (key, value) in [("confidence", new.confidence), ("git", new.git)] {
            if let Some(value) = value {
                head.push(format!("{key}: {}", text(value)?));
            }
        }
        for (key, values) in [("tags", new.tags), ("documents", documents)] {
            if !values.is_empty() {
                head.push(format!("{key}: {}", serde_json::to_string(values)?));
            }
        }
        let evidence = new.evidence.map(|e| format!("\n## Evidence\n\n{e}\n")).unwrap_or_default();
        let file = self.home.join("findings").join(format!("{id:05}-{}.md", slug(new.title)));
        write!(private_file(&file)?, "---\n{}\n---\n\n# {}\n\n{}\n{evidence}", head.join("\n"), new.title, new.body)?;
        Ok(())
    }

    /// Items for this agent, newest first, and whether more are waiting. Marks them read.
    pub fn inbox(&self, reader: Reader, agent: &str, include_read: bool) -> Result<(Vec<Item>, bool)> {
        self.write(|tx| {
            let mut items = tx
                .prepare(&format!(
                    "SELECT * FROM items i WHERE {VISIBLE}
                       AND NOT (i.from_machine = :machine AND i.from_agent = :agent) AND i.at > :since
                       AND (:include_read OR NOT EXISTS
                         (SELECT 1 FROM reads d WHERE d.item = i.id AND d.machine = :machine AND d.agent = :agent))
                     ORDER BY i.id DESC LIMIT :limit"
                ))?
                .query_map(
                    named_params! {
                        ":machine": reader.machine, ":agent": agent, ":isolated": reader.isolated,
                        ":since": now() - INBOX_DAYS * DAY, ":include_read": include_read, ":limit": INBOX_PAGE as i64 + 1,
                    },
                    Item::from_row,
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let more = items.len() > INBOX_PAGE;
            items.truncate(INBOX_PAGE);
            for item in &items {
                tx.execute("INSERT OR IGNORE INTO reads VALUES (?,?,?,?)", params![item.id, reader.machine, agent, now()])?;
            }
            Ok((items, more))
        })
    }

    /// Items this session has not been told about yet and nobody on the machine has read.
    pub fn notices(&self, reader: Reader, session: &str) -> Result<Vec<Item>> {
        self.write(|tx| {
            let last: Option<i64> =
                tx.query_row("SELECT last FROM notices WHERE machine = ? AND session = ?", [reader.machine, session], |r| r.get(0)).optional()?;
            let items = tx
                .prepare(&format!(
                    "SELECT * FROM items i WHERE {VISIBLE} AND i.id > :last AND i.at > :since AND i.from_machine <> :machine
                       AND NOT EXISTS (SELECT 1 FROM reads d WHERE d.item = i.id AND d.machine = :machine)
                     ORDER BY i.id"
                ))?
                .query_map(
                    named_params! {
                        ":machine": reader.machine, ":agent": None::<&str>, ":isolated": reader.isolated,
                        ":last": last.unwrap_or(0), ":since": now() - DAY,
                    },
                    Item::from_row,
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if let Some(newest) = items.last() {
                tx.execute("INSERT OR REPLACE INTO notices VALUES (?,?,?)", params![reader.machine, session, newest.id])?;
            }
            Ok(items)
        })
    }

    /// The latest findings and handovers from other machines.
    pub fn recent(&self, machine: &str, limit: usize) -> Result<Vec<Item>> {
        let db = self.db();
        let items = db
            .prepare(&format!(
                "SELECT * FROM items i WHERE i.kind IN ('finding', 'handover') AND i.from_machine <> :machine AND {VISIBLE}
                 ORDER BY i.id DESC LIMIT :limit"
            ))?
            .query_map(named_params! {":machine": machine, ":agent": None::<&str>, ":isolated": false, ":limit": limit as i64}, Item::from_row)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(items)
    }

    /// Up to two of other machines' findings that share at least two distinctive words with the text, one of them in the
    /// title or tags. Each is returned once per session. `skip` holds ids the session is being told about anyway.
    pub fn hints(&self, machine: &str, session: &str, text: &str, skip: &[i64]) -> Result<Vec<Item>> {
        #[derive(Default)]
        struct Match { words: usize, title: bool, score: f64 }

        let words = keywords(text);
        if words.len() < 2 {
            return Ok(vec![]);
        }
        let mut found: HashMap<i64, Match> = HashMap::new();
        {
            let db = self.db();
            let total: f64 = db.query_row("SELECT count(*) FROM hint_index", [], |r| r.get(0)).map(|n: i64| n as f64)?;
            let mut query = db.prepare("SELECT rowid FROM hint_index WHERE hint_index MATCH ?")?;
            let mut matching = |q: String| query.query_map([q], |r| r.get(0))?.collect::<rusqlite::Result<Vec<i64>>>();
            for word in &words {
                let ids = matching(format!("\"{word}\""))?;
                if ids.is_empty() || ids.len() as f64 > (total * 0.05).max(3.0) {
                    continue;
                }
                let in_title = matching(format!("{{title tags}} : \"{word}\""))?;
                let weight = (1.0 + total / ids.len() as f64).ln();
                for id in ids {
                    let title = in_title.contains(&id);
                    let m = found.entry(id).or_default();
                    m.words += 1;
                    m.title |= title;
                    m.score += if title { 2.0 * weight } else { weight };
                }
            }
        }
        let mut ranked: Vec<_> = found.into_iter().filter(|(id, m)| m.words > 1 && m.title && !skip.contains(id)).collect();
        if ranked.is_empty() {
            return Ok(vec![]);
        }
        ranked.sort_by(|(a, x), (b, y)| y.score.total_cmp(&x.score).then(a.cmp(b)));
        self.write(|tx| {
            tx.execute("DELETE FROM hints WHERE at < ?", [now() - 30 * DAY])?;
            let mut query = tx.prepare(&format!(
                "SELECT * FROM items i WHERE i.id = :id AND i.from_machine <> :machine AND {VISIBLE}
                   AND NOT EXISTS (SELECT 1 FROM hints h WHERE h.machine = :machine AND h.session = :session AND h.item = i.id)"
            ))?;
            let mut items = Vec::new();
            for (id, _) in ranked {
                let row = named_params! {":id": id, ":machine": machine, ":session": session, ":agent": None::<&str>, ":isolated": false};
                items.extend(query.query_row(row, Item::from_row).optional()?);
                if items.len() == 2 {
                    break;
                }
            }
            for item in &items {
                tx.execute("INSERT INTO hints VALUES (?,?,?,?)", params![machine, session, item.id, now()])?;
            }
            Ok(items)
        })
    }

    pub fn search(&self, reader: Reader, query: Option<&str>, limit: i64) -> Result<Vec<Item>> {
        static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}_]+").unwrap());
        let query = query.filter(|q| !q.is_empty());
        // Quote each word so punctuation in a query is never read as search syntax.
        let words = query.map(|q| WORD.find_iter(q).map(|w| format!("\"{}\"*", w.as_str())).collect::<Vec<_>>().join(" OR "));
        if words.as_deref() == Some("") {
            return Ok(vec![]);
        }
        let (join, order) = match words {
            Some(_) => ("JOIN search s ON s.rowid = i.id AND search MATCH :words", "bm25(search)"),
            None => ("", "i.id DESC"),
        };
        let db = self.db();
        let mut statement = db.prepare(&format!(
            "SELECT i.* FROM items i {join} WHERE (:words IS NULL OR 1) AND i.kind IN ('finding', 'handover')
               AND (i.from_machine = :machine OR ({VISIBLE})) ORDER BY {order} LIMIT :limit"
        ))?;
        let items = statement
            .query_map(
                named_params! {":machine": reader.machine, ":agent": None::<&str>, ":isolated": reader.isolated, ":words": words, ":limit": limit},
                Item::from_row,
            )?
            .collect::<rusqlite::Result<_>>()?;
        Ok(items)
    }

    // ---- status page ----

    /// Items from the last 14 days, newest first, with who they went to and who read them. Marks nothing read.
    pub fn list_all(&self, limit: i64) -> Result<Vec<Listed>> {
        let db = self.db();
        let mut statement = db.prepare(
            "SELECT i.*, (SELECT json_group_array(DISTINCT machine) FROM recipients WHERE item = i.id) AS sent_to,
               (SELECT json_group_array(json_object('machine', machine, 'agent', agent)) FROM reads WHERE item = i.id) AS read_by,
               (SELECT json_group_array(name) FROM documents WHERE item = i.id) AS files
             FROM items i WHERE i.at > ? ORDER BY i.id DESC LIMIT ?",
        )?;
        fn json<T: serde::de::DeserializeOwned + Default>(row: &Row, column: &str) -> rusqlite::Result<T> {
            Ok(serde_json::from_str(&row.get::<_, String>(column)?).unwrap_or_default())
        }
        let rows = statement
            .query_map(params![now() - INBOX_DAYS * DAY, limit], |r| {
                Ok(Listed { item: Item::from_row(r)?, to: json(r, "sent_to")?, read_by: json(r, "read_by")?, files: json(r, "files")? })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    /// The ids in a machine's inbox, newest first, and whether each is unread. An item is read once any agent there has read it.
    pub fn inbox_ids(&self, reader: Reader) -> Result<Vec<(i64, bool)>> {
        let db = self.db();
        // What a machine broadcasts is not news to it. What one agent sends another on the same machine is.
        let mut statement = db.prepare(&format!(
            "SELECT i.id, NOT EXISTS (SELECT 1 FROM reads d WHERE d.item = i.id AND d.machine = :machine) AS unread
             FROM items i WHERE {VISIBLE} AND i.at > :since
               AND (i.from_machine <> :machine OR EXISTS (SELECT 1 FROM recipients s WHERE s.item = i.id AND s.machine = :machine))
             ORDER BY i.id DESC"
        ))?;
        let rows = statement
            .query_map(
                named_params! {":machine": reader.machine, ":agent": None::<&str>, ":isolated": reader.isolated, ":since": now() - INBOX_DAYS * DAY},
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    /// When each machine last appears in the log.
    pub fn last_logged(&self) -> Result<BTreeMap<String, i64>> {
        let db = self.db();
        let mut statement = db.prepare("SELECT machine, max(at) FROM log WHERE machine IS NOT NULL AND agent IS NOT 'person' GROUP BY machine")?;
        let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    // ---- private answers ----

    pub fn answer_state(&self, question: i64) -> Result<Option<AnswerState>> {
        let row = |r: &Row| Ok(AnswerState { status: r.get("status")?, agent: r.get("agent")?, answer: r.get("answer")? });
        Ok(self.db().query_row("SELECT * FROM answers WHERE question = ?", [question], row).optional()?)
    }

    pub fn hold_answer(&self, question: i64, agent: &str, answer: &str) -> Result<()> {
        self.db().execute("INSERT INTO answers VALUES (?, 'pending', ?, ?, ?)", params![question, agent, answer, now()])?;
        Ok(())
    }

    pub fn pending_answers(&self) -> Result<Vec<PendingAnswer>> {
        let db = self.db();
        let mut query = db.prepare(
            "SELECT i.*, a.answer, a.agent AS answered_by FROM answers a JOIN items i ON i.id = a.question WHERE a.status = 'pending' ORDER BY a.at",
        )?;
        let rows = query
            .query_map([], |r| Ok(PendingAnswer { question: Item::from_row(r)?, answer: r.get("answer")?, answered_by: r.get("answered_by")? }))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    pub fn close_question(&self, question: i64, status: &str) -> Result<()> {
        self.db().execute(
            "INSERT INTO answers (question, status, at) VALUES (?, ?, ?)
             ON CONFLICT (question) DO UPDATE SET status = excluded.status, at = excluded.at",
            params![question, status, now()],
        )?;
        Ok(())
    }

    // ---- documents ----

    /// A place for bytes on their way in.
    pub fn temp_file(&self) -> TempFile {
        let id = random_bytes::<16>().map(|b| format!("{b:02x}")).concat();
        TempFile(self.home.join("documents").join(format!("upload-{id}.tmp")))
    }

    /// Registers a file already on disk (it is moved in) and returns its id.
    pub fn add_document(&self, machine: &str, name: &str, file: &Path) -> Result<i64> {
        let name = document_name(name)?;
        let bytes = fs::metadata(file)?.len() as i64;
        self.write(|tx| {
            // Uploads that were never handed over.
            let old: Vec<i64> = tx
                .prepare("DELETE FROM documents WHERE item IS NULL AND at < ? RETURNING id")?
                .query_map([now() - DAY], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            for id in old {
                let _ = fs::remove_file(self.document_path(id));
            }
            tx.execute("INSERT INTO documents (machine,name,bytes,at) VALUES (?,?,?,?)", params![machine, name, bytes, now()])?;
            let id = tx.last_insert_rowid();
            fs::rename(file, self.document_path(id))?;
            Ok(id)
        })
    }

    pub fn documents(&self, item: i64) -> Result<Vec<Document>> {
        let db = self.db();
        let mut query = db.prepare("SELECT * FROM documents WHERE item = ? ORDER BY id")?;
        let rows = query.query_map([item], |r| self.document_row(r))?.collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    /// The document, if this machine may see its handover or uploaded it and has not handed it over yet.
    pub fn document(&self, id: i64, reader: Reader) -> Result<Option<Document>> {
        let db = self.db();
        let found = db
            .query_row("SELECT * FROM documents WHERE id = ?", [id], |r| Ok((self.document_row(r)?, r.get::<_, String>("machine")?)))
            .optional()?;
        let Some((doc, uploader)) = found else { return Ok(None) };
        let allowed = match doc.item {
            Some(item) => is_visible(&db, item, reader)?,
            None => uploader == reader.machine,
        };
        Ok(allowed.then_some(doc))
    }

    fn document_row(&self, r: &Row) -> rusqlite::Result<Document> {
        let id = r.get("id")?;
        Ok(Document { id, name: r.get("name")?, bytes: r.get("bytes")?, item: r.get("item")?, file: self.document_path(id) })
    }

    fn document_text(&self, id: i64) -> Result<String> {
        let mut bytes = Vec::new();
        fs::File::open(self.document_path(id))?.take(INDEXED_TEXT).read_to_end(&mut bytes)?;
        Ok(if bytes.contains(&0) { String::new() } else { String::from_utf8_lossy(&bytes).into_owned() })
    }

    // ---- annotations ----

    pub fn annotate(&self, target: &str, line: Option<i64>, machine: &str, agent: &str, note: &str) -> Result<()> {
        self.db().execute(
            "INSERT INTO annotations (at,target,line,machine,agent,note) VALUES (?,?,?,?,?,?)",
            params![now(), target, line, machine, agent, note],
        )?;
        Ok(())
    }

    pub fn annotations(&self, target: &str) -> Result<Vec<Annotation>> {
        let db = self.db();
        let mut query = db.prepare("SELECT * FROM annotations WHERE target = ? ORDER BY line, id")?;
        let row = |r: &Row| Ok(Annotation { at: r.get("at")?, line: r.get("line")?, machine: r.get("machine")?, agent: r.get("agent")?, note: r.get("note")? });
        let rows = query.query_map([target], row)?.collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }
}
