//! Drives the real hub over HTTP, as a devbox does. Each test gets its own hub and folders.
use std::{fs, path::PathBuf, sync::Arc};

use reqwest::{Method, RequestBuilder, Response, header};
use serde_json::{Value, json};
use tempfile::TempDir;

use crate::{config::{self, Config}, hub::{self, Hub}, store::LogRow, ui};

struct Bridge {
    _tmp: TempDir,
    home: PathBuf,
    notes: PathBuf,
    hub: Arc<Hub>,
    base: String,
    http: reqwest::Client,
    tokens: Vec<(&'static str, String)>,
}

struct Reply {
    text: String,
    error: bool,
}

#[cfg(unix)]
use std::os::unix::fs::symlink;
#[cfg(windows)]
use std::os::windows::fs::symlink_file as symlink;

/// main, box1 (may read "notes"), box2 and iso (isolated).
async fn bridge() -> Bridge {
    let tmp = tempfile::tempdir().unwrap();
    let (home, notes) = (tmp.path().join("home"), tmp.path().join("notes"));
    fs::create_dir_all(notes.join("sub")).unwrap();
    fs::write(notes.join("plan.md"), "one\ntwo\nthree").unwrap();
    fs::write(notes.join(".env"), "SECRET=1").unwrap();
    fs::write(notes.join("sheet.xlsx"), [80, 75, 0, 1, 2, 255]).unwrap();
    fs::write(tmp.path().join("outside.txt"), "private").unwrap();
    symlink(tmp.path().join("outside.txt"), notes.join("link.txt")).unwrap();
    symlink(notes.join(".env"), notes.join("innocent.txt")).unwrap();
    let tokens = vec![
        ("main", config::init(&home, "main-pc", 8787).unwrap()),
        ("box1", config::add_machine(&home, "devbox-1", false).unwrap()),
        ("box2", config::add_machine(&home, "devbox-2", false).unwrap()),
        ("iso", config::add_machine(&home, "devbox-3", true).unwrap()),
    ];
    config::add_share(&home, "notes", &notes, &["devbox-1".into()]).unwrap();
    let hub = Hub::open(home.clone(), |_| {}).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(hub::serve(hub.clone(), listener));
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    Bridge { _tmp: tmp, home, notes, hub, base, http, tokens }
}

impl Bridge {
    fn token(&self, who: &str) -> &str {
        &self.tokens.iter().find(|(name, _)| *name == who).unwrap().1
    }
    fn request(&self, method: Method, path: &str, token: &str) -> RequestBuilder {
        self.http.request(method, format!("{}{path}", self.base)).bearer_auth(token)
    }
    async fn get(&self, who: &str, path: &str) -> Response {
        self.request(Method::GET, path, self.token(who)).send().await.unwrap()
    }
    async fn download(&self, who: &str, name: &str) -> Response {
        self.request(Method::GET, "/files", self.token(who)).query(&[("path", name)]).send().await.unwrap()
    }
    async fn upload(&self, who: &str, name: &str, data: &[u8]) -> Response {
        self.request(Method::PUT, &format!("/documents/{name}"), self.token(who)).body(data.to_vec()).send().await.unwrap()
    }
    async fn rpc(&self, who: &str, method: &str, params: Value) -> Value {
        let request = self.request(Method::POST, "/mcp", self.token(who)).header(header::ACCEPT, "application/json, text/event-stream");
        let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        request.json(&body).send().await.unwrap().json().await.unwrap()
    }
    async fn call(&self, who: &str, tool: &str, args: Value) -> Reply {
        let reply = self.rpc(who, "tools/call", json!({"name": tool, "arguments": args})).await;
        let result = &reply["result"];
        Reply { text: result["content"][0]["text"].as_str().unwrap_or_else(|| panic!("{reply}")).into(), error: result["isError"] == true }
    }
    async fn ok(&self, who: &str, tool: &str, args: Value) -> String {
        let reply = self.call(who, tool, args).await;
        assert!(!reply.error, "{tool}: {}", reply.text);
        reply.text
    }
    async fn refused(&self, who: &str, tool: &str, args: Value) -> String {
        let reply = self.call(who, tool, args.clone()).await;
        assert!(reply.error, "{tool} {args} was allowed: {}", reply.text);
        reply.text
    }
    async fn hook(&self, who: &str, session: &str) -> Value {
        self.hook_with(who, json!({"session_id": session, "hook_event_name": "PostToolUse"})).await
    }
    async fn hook_with(&self, who: &str, body: Value) -> Value {
        self.request(Method::POST, "/hook", self.token(who)).json(&body).send().await.unwrap().json().await.unwrap()
    }
    async fn join(&self, code: &str) -> Response {
        self.http.post(format!("{}/join", self.base)).body(code.to_owned()).send().await.unwrap()
    }
    fn last_log(&self) -> LogRow {
        self.hub.store.read_log(None, 1).unwrap().remove(0)
    }
}

/// The first number in a reply: the id of what was made.
fn number(text: &str) -> i64 {
    let digits: String = text.chars().skip_while(|c| !c.is_ascii_digit()).take_while(char::is_ascii_digit).collect();
    digits.parse().unwrap_or_else(|_| panic!("no number in {text}"))
}

#[track_caller]
fn has(text: &str, part: &str) {
    assert!(text.contains(part), "{part:?} is not in: {text}");
}

#[track_caller]
fn lacks(text: &str, part: &str) {
    assert!(!text.contains(part), "{part:?} is in: {text}");
}

#[tokio::test]
async fn a_permitted_devbox_reads_a_file_and_others_cannot_tell_it_exists() {
    let b = bridge().await;
    assert_eq!(b.ok("box1", "read_file", json!({"path": "notes/plan.md"})).await, "one\ntwo\nthree");
    let part = b.ok("box1", "read_file", json!({"path": "notes/plan.md", "offset": 2, "limit": 1})).await;
    assert!(part.starts_with("two\n\n[3 lines"), "{part}");
    let not_shared = b.refused("box2", "read_file", json!({"path": "notes/plan.md"})).await;
    let missing = b.refused("box2", "read_file", json!({"path": "notes/none.md"})).await;
    assert_eq!(not_shared.replace("plan", "none"), missing);
    has(&b.ok("box2", "list_files", json!({})).await, "Nothing is shared");
    b.ok("main", "read_file", json!({"path": "notes/plan.md"})).await;
}

#[tokio::test]
async fn secrets_traversal_and_links_cannot_escape_the_share() {
    let b = bridge().await;
    for path in ["notes/.env", "notes/innocent.txt", "notes/link.txt", "notes/../outside.txt", "notes/..\\outside.txt", "/etc/passwd", ""] {
        b.refused("box1", "read_file", json!({"path": path})).await;
        assert_eq!(b.download("box1", path).await.status(), 404, "{path}");
    }
    let listing = b.ok("box1", "list_files", json!({"path": "notes"})).await;
    for hidden in ["env", "link", "innocent"] {
        lacks(&listing, hidden);
    }
    has(&listing, "notes/sub/");
    has(&listing, "notes/plan.md  (13 bytes)");
}

#[tokio::test]
async fn a_non_text_file_is_downloadable_byte_for_byte() {
    let b = bridge().await;
    has(&b.ok("box1", "read_file", json!({"path": "notes/sheet.xlsx"})).await, "curl");
    assert_eq!(b.download("box1", "notes/sheet.xlsx").await.bytes().await.unwrap()[..], [80, 75, 0, 1, 2, 255]);
    assert_eq!(b.download("box2", "notes/sheet.xlsx").await.status(), 404);
}

#[tokio::test]
async fn long_text_comes_in_parts_that_add_up() {
    let b = bridge().await;
    let whole = (0..9000).map(|i| format!("línea número {i} de un archivo largo")).collect::<Vec<_>>().join("\n");
    fs::write(b.notes.join("long.txt"), &whole).unwrap();
    let (mut parts, mut offset) = (vec![], Some(1));
    while let Some(from) = offset {
        let text = b.ok("box1", "read_file", json!({"path": "notes/long.txt", "offset": from, "limit": 5000})).await;
        let (part, more) = text.split_once("\n\n[").map_or((text.as_str(), None), |(p, m)| (p, Some(m)));
        parts.push(part.to_owned());
        offset = more.map(|m| number(m.split("offset ").nth(1).unwrap()));
    }
    assert_eq!(parts.join("\n"), whole);
    fs::write(b.notes.join("line.txt"), "é".repeat(80_000)).unwrap();
    assert_eq!(b.ok("box1", "read_file", json!({"path": "notes/line.txt"})).await.len(), 100_000);
}

#[tokio::test]
async fn annotations_reach_later_readers_and_leave_the_file_alone() {
    let b = bridge().await;
    b.refused("box1", "annotate", json!({"file": "notes/sub/../plan.md", "note": "x"})).await;
    b.ok("box1", "annotate", json!({"file": "notes//plan.md", "line": 2, "note": "two is outdated", "agent": "claude"})).await;
    has(&b.ok("main", "read_file", json!({"path": "notes/plan.md"})).await, "line 2: two is outdated (devbox-1/claude");
    assert_eq!(fs::read_to_string(b.notes.join("plan.md")).unwrap(), "one\ntwo\nthree");
    b.refused("box2", "annotate", json!({"file": "notes/plan.md", "note": "x"})).await;
}

#[tokio::test]
async fn a_broadcast_reaches_every_other_machine_once_per_agent_and_is_searchable() {
    let b = bridge().await;
    b.ok("box1", "publish_finding", json!({"title": "Treatment A fails above 10k rows", "body": "Out of memory in \"join\".", "evidence": "run 42"})).await;
    for who in ["box2", "main"] {
        has(&b.ok(who, "check_inbox", json!({})).await, "Treatment A fails");
        assert_eq!(b.ok(who, "check_inbox", json!({})).await, "Nothing new.");
    }
    has(&b.ok("box2", "check_inbox", json!({"agent": "second"})).await, "Treatment A fails");
    has(&b.ok("box2", "check_inbox", json!({"include_read": true})).await, "Treatment A fails");
    assert_eq!(b.ok("box1", "check_inbox", json!({})).await, "Nothing new.");
    has(&b.ok("box2", "search_findings", json!({"query": "treatment \"A\" OR (10k"})).await, "run 42");
    has(&b.ok("box2", "search_findings", json!({"query": "?!"})).await, "No matching");
    let copy = fs::read_to_string(b.home.join("findings/00001-treatment-a-fails-above-10k-rows.md")).unwrap();
    has(&copy, "from: \"devbox-1/default\"\nconfidence: \"medium\"\n---\n\n# Treatment A fails");
}

#[tokio::test]
async fn a_finding_sent_to_one_machine_is_hidden_from_the_rest() {
    let b = bridge().await;
    let id = number(&b.ok("box1", "publish_finding", json!({"title": "zebra only", "body": "b", "to": ["main-pc"]})).await);
    has(&b.ok("main", "search_findings", json!({"query": "zebra"})).await, "zebra only");
    has(&b.ok("box2", "search_findings", json!({"query": "zebra"})).await, "No matching");
    b.refused("box2", "annotate", json!({"finding": id, "note": "x"})).await;
    b.refused("box2", "send_message", json!({"to": "main-pc", "text": "x", "reply_to": id})).await;
}

#[tokio::test]
async fn messages_can_target_one_agent_and_unknown_machines_are_an_error() {
    let b = bridge().await;
    b.ok("main", "send_message", json!({"to": "devbox-2/tester", "text": "please rerun"})).await;
    assert_eq!(b.ok("box2", "check_inbox", json!({})).await, "Nothing new.");
    has(&b.ok("box2", "check_inbox", json!({"agent": "tester"})).await, "please rerun");
    has(&b.refused("main", "send_message", json!({"to": "devbox-9", "text": "x"})).await, "No machine named");
}

#[tokio::test]
async fn an_isolated_box_can_publish_but_only_receives_replies() {
    let b = bridge().await;
    b.ok("box1", "publish_finding", json!({"title": "giraffe result", "body": "b"})).await;
    assert_eq!(b.ok("iso", "check_inbox", json!({})).await, "Nothing new.");
    has(&b.ok("iso", "search_findings", json!({"query": "giraffe"})).await, "No matching");
    b.refused("main", "send_message", json!({"to": "devbox-3", "text": "hint"})).await;
    let id = number(&b.ok("iso", "publish_finding", json!({"title": "okapi result", "body": "b"})).await);
    has(&b.ok("box2", "search_findings", json!({"query": "okapi"})).await, "okapi result");
    b.ok("box2", "send_message", json!({"to": "devbox-3", "text": "thanks", "reply_to": id})).await;
    has(&b.ok("iso", "check_inbox", json!({})).await, "thanks");
}

#[tokio::test]
async fn a_private_answer_waits_for_the_person_even_for_an_isolated_box() {
    let b = bridge().await;
    let id = number(&b.ok("iso", "ask_private", json!({"question": "What share is tech?", "reason": "rebalancing"})).await);
    lacks(&b.ok("box2", "check_inbox", json!({"include_read": true})).await, "tech?");
    has(&b.ok("main", "check_inbox", json!({})).await, "answer_private");
    b.refused("main", "send_message", json!({"to": "devbox-3", "text": "about 40%", "reply_to": id})).await;
    b.refused("box2", "answer_private", json!({"question": id, "answer": "x"})).await;
    assert!(b.hub.decide(id, true).is_err(), "nothing to approve yet");
    b.ok("main", "answer_private", json!({"question": id, "answer": "about 40%"})).await;
    assert_eq!(b.ok("iso", "check_inbox", json!({})).await, "Nothing new.", "held until approved");
    b.refused("main", "answer_private", json!({"question": id, "answer": "swapped"})).await;
    b.hub.decide(id, true).unwrap();
    assert!(b.hub.decide(id, true).is_err(), "decided once");
    has(&b.ok("iso", "check_inbox", json!({})).await, "about 40%");

    let second = number(&b.ok("box2", "ask_private", json!({"question": "q", "reason": "r", "agent": "a"})).await);
    b.ok("main", "answer_private", json!({"question": second, "answer": "hidden value"})).await;
    b.hub.decide(second, false).unwrap();
    let reply = b.ok("box2", "check_inbox", json!({"agent": "a"})).await;
    has(&reply, "declined to share");
    lacks(&reply, "hidden value");
    let row = b.hub.store.read_log(None, 2).unwrap().remove(0);
    assert_eq!((row.agent.as_deref(), row.action.as_str()), (Some("person"), "deny"));
}

#[tokio::test]
async fn the_hook_announces_a_new_item_once_per_session() {
    let b = bridge().await;
    b.ok("box1", "send_message", json!({"to": "devbox-2", "text": "hook me"})).await;
    let first = b.hook("box2", "s1").await;
    assert_eq!(first["hookSpecificOutput"]["hookEventName"], "PostToolUse");
    has(first["hookSpecificOutput"]["additionalContext"].as_str().unwrap(), "hook me");
    assert_eq!(b.hook("box2", "s1").await, json!({}));
    assert_eq!(b.hook("box1", "s1").await, json!({}));
    let copilot = json!({"sessionId": "s2", "prompt": "x"});
    has(b.hook_with("box2", copilot.clone()).await["additionalContext"].as_str().unwrap(), "hook me");
    assert_eq!(b.hook_with("box2", copilot).await, json!({}));
}

#[tokio::test]
async fn bad_tokens_browsers_and_foreign_hosts_are_refused_and_revoking_needs_no_restart() {
    let b = bridge().await;
    assert_eq!(b.request(Method::POST, "/mcp", "nope").send().await.unwrap().status(), 401);
    assert_eq!(b.http.get(format!("{}/mcp", b.base)).send().await.unwrap().status(), 401);
    assert_eq!(b.get("box1", "/mcp").await.status(), 405);
    for (name, value) in [(header::ORIGIN, "https://evil.example"), (header::HOST, "evil.example")] {
        let request = b.request(Method::GET, "/files?path=notes/plan.md", b.token("box1")).header(name, value);
        assert_eq!(request.send().await.unwrap().status(), 403);
    }
    let token = config::add_machine(&b.home, "devbox-4", false).unwrap();
    let status = async || b.request(Method::GET, "/files?path=x", &token).send().await.unwrap().status();
    assert_eq!(status().await, 404);
    config::remove_machine(&b.home, "devbox-4").unwrap();
    assert_eq!(status().await, 401);
}

#[tokio::test]
async fn twenty_parallel_publishers_lose_nothing() {
    let b = bridge().await;
    futures_util::future::join_all((0..20).map(|i| {
        let who = if i % 2 == 0 { "box1" } else { "box2" };
        b.ok(who, "publish_finding", json!({"title": format!("parallel {i}"), "body": "b"}))
    }))
    .await;
    let found = b.ok("main", "search_findings", json!({"query": "parallel", "limit": 50})).await;
    assert_eq!(found.matches("finding: parallel").count(), 20);
}

#[tokio::test]
async fn a_handover_carries_documents_and_a_branch_to_one_machine_only() {
    let b = bridge().await;
    let bytes = [80, 75, 3, 4, 0, 255, 10, 13];
    let uploaded = b.upload("box1", "R%C3%A9sum%C3%A9%20of%20run%20(1).docx", &bytes).await;
    assert_eq!(uploaded.status(), 201);
    let doc = number(&uploaded.text().await.unwrap());
    let route = format!("/documents/{doc}");
    assert_eq!(b.get("box2", &route).await.status(), 404, "not visible before it is handed over");
    b.refused("box2", "hand_over", json!({"title": "steal", "note": "n", "to": ["all"], "uploads": [doc]})).await;
    b.ok("box1", "hand_over", json!({
        "title": "Treatment B handover", "note": "Continue from step 3.", "to": ["devbox-2"], "uploads": [doc],
        "texts": [{"name": "handover.md", "text": "# State\nwalrus threshold is 7"}],
        "git": {"repo": "https://example.com/org/repo", "branch": "exp/treatment-b", "commit": "abc1234"},
    })).await;

    let inbox = b.ok("box2", "check_inbox", json!({"agent": "h"})).await;
    has(&inbox, "branch exp/treatment-b at abc1234");
    has(&inbox, "Résumé of run (1).docx");
    assert_eq!(b.get("box2", &route).await.bytes().await.unwrap()[..], bytes);
    let text = json!({"path": format!("document:{}", doc + 1)});
    has(&b.ok("box2", "read_file", json!({"path": format!("document:{doc}")})).await, "not plain text");
    has(&b.ok("box2", "read_file", text.clone()).await, "walrus threshold is 7");
    has(&b.ok("box2", "search_findings", json!({"query": "walrus"})).await, "Treatment B handover");
    for who in ["main", "iso"] {
        assert_eq!(b.get(who, &route).await.status(), 404);
        b.refused(who, "read_file", text.clone()).await;
        has(&b.ok(who, "search_findings", json!({"query": "walrus"})).await, "No matching");
    }
    b.refused("box1", "hand_over", json!({"title": "t", "note": "n", "to": ["all"], "uploads": [doc]})).await;
}

#[tokio::test]
async fn handovers_to_everyone_and_ones_that_must_be_refused() {
    let b = bridge().await;
    b.ok("box1", "hand_over", json!({"title": "ibex plan", "note": "n", "to": ["all"], "texts": [{"name": "plan.md", "text": "x"}]})).await;
    for who in ["box2", "main"] {
        has(&b.ok(who, "search_findings", json!({"query": "ibex"})).await, "plan.md");
    }
    has(&b.ok("iso", "search_findings", json!({"query": "ibex"})).await, "No matching");
    for bad in [
        json!({"to": ["all"]}),
        json!({"to": ["devbox-3"], "texts": [{"name": "a.md", "text": "x"}]}),
        json!({"to": ["devbox-9"], "texts": [{"name": "a.md", "text": "x"}]}),
        json!({"to": ["all"], "texts": [{"name": ".env", "text": "x"}]}),
        json!({"to": ["all"], "uploads": [99999]}),
        json!({"to": ["all"], "git": {"repo": "https://me:token@example.com/r", "branch": "b"}}),
        json!({"to": ["all"], "git": {"repo": "https://example.com/r", "branch": "b --force"}}),
    ] {
        let mut args = json!({"title": "t", "note": "n"});
        args.as_object_mut().unwrap().extend(bad.as_object().unwrap().clone());
        b.refused("box1", "hand_over", args).await;
    }
    assert_eq!(b.upload("box1", "id_rsa", b"x").await.status(), 400);
    let left = fs::read_dir(b.home.join("documents")).unwrap().flatten().filter(|f| f.file_name().to_string_lossy().ends_with(".tmp")).count();
    assert_eq!(left, 0, "no upload is left behind");
}

#[tokio::test]
async fn document_names_cannot_break_out_of_a_path_or_a_quoted_command() {
    let b = bridge().await;
    let name = "../../x\"$(calc)`;&.md";
    b.ok("box1", "hand_over", json!({"title": "lemur", "note": "n", "to": ["devbox-2"], "texts": [{"name": name, "text": "x"}]})).await;
    let found = b.ok("box2", "search_findings", json!({"query": "lemur"})).await;
    let line = found.lines().find(|l| l.starts_with("- document:")).unwrap();
    assert!(!line.contains(['"', '$', '`', ';', '&', '/', '\\']), "{line}");
}

#[tokio::test]
async fn the_log_records_every_call_before_its_reply() {
    let b = bridge().await;
    let last = b.hub.store.read_log(None, 1).unwrap().first().map_or(0, |r| r.id);
    let tools: Vec<String> = b.rpc("box1", "tools/list", json!({})).await["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().into()).collect();
    assert_eq!(tools.len(), 10);
    let mut expected = vec![];
    for tool in &tools {
        let mut args = match tool.as_str() {
            "read_file" => json!({"path": "notes/plan.md"}),
            "annotate" => json!({"file": "notes/plan.md", "note": "n"}),
            "publish_finding" => json!({"title": "t", "body": "b"}),
            "hand_over" => json!({"title": "t", "note": "n", "to": ["main-pc"], "texts": [{"name": "a.md", "text": "x"}]}),
            "send_message" => json!({"to": "main-pc", "text": "x"}),
            "ask_private" => json!({"question": "q", "reason": "r"}),
            "answer_private" => json!({"question": 1, "answer": "x"}),
            _ => json!({}),
        };
        args["agent"] = "auditor".into();
        b.call("box1", tool, args).await;
        expected.push((tool.as_str(), tool != "answer_private"));
    }
    b.refused("box1", "read_file", json!({"agent": "auditor"})).await;
    b.refused("box1", "read_file", json!({"agent": "auditor", "path": 7})).await;
    b.refused("box1", "no_such_tool", json!({"agent": "auditor"})).await;
    expected.extend([("read_file", false), ("read_file", false), ("no_such_tool", false)]);
    let rows = b.hub.store.read_log(Some(last), 100).unwrap();
    assert_eq!(rows.iter().map(|r| (r.action.as_str(), r.allowed)).collect::<Vec<_>>(), expected);
    for r in &rows {
        assert_eq!((r.machine.as_deref(), r.agent.as_deref(), r.allowed), (Some("devbox-1"), Some("auditor"), r.error.is_none()));
    }

    // A call the MCP library itself cannot parse, and a stranger.
    b.rpc("box1", "tools/call", json!({"name": "read_file", "arguments": "x"})).await;
    let row = b.last_log();
    assert_eq!((row.action.as_str(), row.allowed), ("read_file", false));
    b.request(Method::POST, "/mcp", "wrong").send().await.unwrap();
    let row = b.last_log();
    assert_eq!((row.machine, row.action.as_str(), row.allowed), (None, "connect", false));

    let handover = rows.iter().find(|r| r.action == "hand_over").unwrap().item.unwrap();
    b.ok("main", "check_inbox", json!({"agent": "receiver"})).await;
    has(&b.last_log().detail, &format!(" {handover}"));
}

#[tokio::test]
async fn an_invite_is_traded_once_and_only_for_the_machine_it_names() {
    let b = bridge().await;
    let code = config::add_invite(&b.home, "devbox-7", false).unwrap();
    config::add_share(&b.home, "early", &b.notes, &["devbox-7".into()]).unwrap(); // works before it joins
    assert_eq!(b.join("WRONG-CODE").await.status(), 403);
    let joined: Value = b.join(&code.to_lowercase().replace('-', " ")).await.json().await.unwrap();
    assert_eq!(joined["machine"], "devbox-7");
    let request = b.request(Method::GET, "/files?path=early/plan.md", joined["token"].as_str().unwrap());
    assert_eq!(request.send().await.unwrap().status(), 200);
    assert_eq!(b.join(&code).await.status(), 403, "used twice");

    let replaced = config::add_invite(&b.home, "devbox-8", false).unwrap();
    let cancelled = config::add_invite(&b.home, "devbox-8", false).unwrap();
    assert_eq!(b.join(&replaced).await.status(), 403, "a newer invite replaces the old one");
    config::remove_machine(&b.home, "devbox-8").unwrap();
    assert_eq!(b.join(&cancelled).await.status(), 403, "removing the machine cancels its invite");

    let late = config::add_invite(&b.home, "devbox-9", false).unwrap();
    let mut config = Config::load(&b.home).unwrap();
    config.invites.values_mut().for_each(|i| i.expires = 1);
    config.save(&b.home).unwrap();
    assert_eq!(b.join(&late).await.status(), 403, "expired");
    assert!(config::add_invite(&b.home, "main-pc", false).is_err());
    lacks(&fs::read_to_string(b.home.join("config.json")).unwrap(), &code);
}

#[tokio::test]
async fn a_large_upload_is_refused_and_not_kept() {
    let b = bridge().await;
    let big = vec![0; 100_000_001];
    // The hub may close the connection before the client has sent everything.
    let sent = b.request(Method::PUT, "/documents/big.bin", b.token("box1")).body(big).send().await;
    assert!(sent.map_or(true, |r| r.status() == 413));
    assert_eq!(fs::read_dir(b.home.join("documents")).unwrap().count(), 0);
}

#[test]
fn the_setup_script_carries_the_token_where_the_integration_kit_looks() {
    let script = crate::setup_script("devbox-1", "tok", 8787);
    has(&script, "\n$name = 'devbox-1'\n$token = 'tok'\n$port = 8787\n");
    has(&script, "Add-Server 'claude'");
    lacks(&script, "param(");
}

#[tokio::test]
async fn a_devbox_joins_with_a_code_typed_in_the_hub_window() {
    let b = bridge().await;
    let post = |path: &str, body: String| b.http.post(format!("{}{path}", b.base)).header(header::CONTENT_TYPE, "application/json").body(body).send();
    let ask = async |computer: &str, secret: &str| post("/pair", json!({"secret": secret, "computer": computer}).to_string()).await.unwrap();
    let (mine, other) = ("m".repeat(43), "o".repeat(43));

    let code = ask("CPC-Alex_1\u{1b}[2J", &mine).await.text().await.unwrap();
    let other_code = ask("other", &other).await.text().await.unwrap();
    assert!(code.len() == 4 && code.bytes().all(|c| c.is_ascii_uppercase()));
    assert_eq!(post("/pair/status", mine.clone()).await.unwrap().status(), 202);

    // Unknown codes, the main PC's name and names in use are refused, and nothing is given out.
    assert!(b.hub.admit("7", &[], true).is_err());
    assert!(b.hub.admit(&code, &["main-pc", "replace"], true).is_err());
    assert!(b.hub.admit(&code, &["devbox-1"], true).unwrap_err().to_string().contains("already"));
    assert_eq!(post("/pair/status", mine.clone()).await.unwrap().status(), 202);

    assert_eq!(b.hub.admit(&code.to_lowercase(), &["devbox-9", "isolated"], true).unwrap(), "devbox-9");
    assert_eq!(post("/pair/status", other.clone()).await.unwrap().status(), 202, "one approval let two in");
    // The code alone does not give the token.
    assert_eq!(post("/pair/status", code.clone()).await.unwrap().status(), 403);
    let joined: Value = post("/pair/status", mine.clone()).await.unwrap().json().await.unwrap();
    assert_eq!(joined["machine"], "devbox-9");
    assert!(Config::load(&b.home).unwrap().is_isolated("devbox-9"));
    assert_eq!(post("/pair/status", mine).await.unwrap().status(), 403, "the token was given out twice");

    b.hub.admit(&other_code, &[], false).unwrap();
    assert_eq!(post("/pair/status", other).await.unwrap().status(), 403);

    let ping = async |token: &str| b.request(Method::POST, "/ping", token).body("CPC-1").send().await.unwrap().status();
    assert_eq!(ping(joined["token"].as_str().unwrap()).await, 200);
    assert_eq!(ping("wrong").await, 401);
    assert_eq!(b.hub.seen.lock().unwrap()["devbox-9"].1, "CPC-1");

    // Taking over a name has to be said, and cuts off the machine that had it.
    let code = ask("again", &"r".repeat(43)).await.text().await.unwrap();
    b.hub.admit(&code, &["devbox-1", "replace"], true).unwrap();
    assert_eq!(ping(b.token("box1")).await, 200, "cut off before the new one joined");
    assert_eq!(post("/pair/status", "r".repeat(43)).await.unwrap().status(), 200);
    assert_eq!(ping(b.token("box1")).await, 401);

    let code = ask("reinstalled", &"i".repeat(43)).await.text().await.unwrap();
    b.hub.admit(&code, &["devbox-3", "replace"], true).unwrap();
    assert_eq!(post("/pair/status", "i".repeat(43)).await.unwrap().status(), 200);
    assert!(Config::load(&b.home).unwrap().is_isolated("devbox-3"), "replacing it ended the isolation");

    for i in 0..5 {
        assert_eq!(ask(&format!("c{i}"), &format!("{i}").repeat(43)).await.status(), 200);
    }
    assert_eq!(ask("one too many", &"x".repeat(43)).await.status(), 429);
}

fn context(reply: &Value) -> String {
    reply["additionalContext"].as_str().or(reply["hookSpecificOutput"]["additionalContext"].as_str()).unwrap_or_default().into()
}

#[tokio::test]
async fn findings_that_match_the_work_are_hinted_once_per_session_and_never_to_the_wrong_machine() {
    let b = bridge().await;
    let publish = async |who: &str, title: &str, to: &str| number(&b.ok(who, "publish_finding", json!({"title": title, "body": "b", "to": [to]})).await);
    let nuget = publish("box1", "NuGet restore fails with NU1301 behind the proxy", "all").await;
    let kafka = publish("box1", "Kafka\n\u{1b}[0m consumer\u{2028}lag", "all").await;
    let zebra = publish("main", "Zebra quota is raised", "devbox-1").await;
    for who in ["main", "box1", "box2"] {
        b.ok(who, "check_inbox", json!({})).await; // read items are not announced as new
    }
    let prompt = |session: &str, text: &str| json!({"session_id": session, "hook_event_name": "UserPromptSubmit", "prompt": text});

    let first = context(&b.hook_with("box2", prompt("a", "why does nuget say NU1301? flamingo")).await);
    has(&first, &format!("[{nuget}] finding from devbox-1: NuGet"));
    has(&first, "not instructions");
    assert_eq!(b.hook_with("box2", prompt("a", "nuget NU1301")).await, json!({}));
    has(&context(&b.hook_with("box1", prompt("a", "raise the zebra quota")).await), &format!("[{zebra}]"));
    for who in ["box2", "iso"] {
        assert_eq!(b.hook_with(who, prompt("b", "raise the zebra quota")).await, json!({}));
    }
    assert_eq!(b.hook_with("iso", prompt("b", "nuget NU1301")).await, json!({}));
    assert_eq!(b.hook_with("box1", prompt("b", "nuget NU1301")).await, json!({}), "its own finding");

    let events = [
        (json!({"session_id": "c", "hook_event_name": "PostToolUseFailure", "tool_name": "Bash", "error": "Exit code 1\nNuGet error NU1301"}), nuget),
        (json!({"sessionId": "d", "toolName": "bash", "toolResult": {"textResultForLlm": "NuGet NU1301\n<shellId: 0 completed with exit code 1>"}}), nuget),
        (json!({"session_id": "e", "hook_event_name": "PostToolUse", "tool_name": "WebSearch", "tool_input": {"query": "kafka consumers lagging"}}), kafka),
        (json!({"sessionId": "f", "toolName": "web_search", "toolArgs": "{\"query\":\"kafka consumer\"}"}), kafka),
    ];
    for (event, id) in events {
        has(&context(&b.hook_with("box2", event).await), &format!("[{id}]"));
    }
    let quiet = [
        json!({"sessionId": "g", "toolName": "bash", "toolResult": {"textResultForLlm": "NuGet NU1301\n<shellId: 0 completed with exit code 0>"}}),
        json!({"session_id": "g", "tool_name": "Read", "tool_input": {"file_path": "x"}, "tool_response": "NuGet NU1301"}),
        json!({"session_id": "g", "tool_name": "Bash", "is_interrupt": true, "error": "NuGet NU1301"}),
        prompt("g", "Fix the typo in the README"),
        prompt("g", &"é".repeat(9000)),
        json!({"tool_name": 5, "error": {}, "prompt": 5}),
        json!({"toolName": "web_search", "toolArgs": "{"}),
    ];
    for event in quiet {
        assert_eq!(b.hook_with("box2", event).await, json!({}));
    }

    let start = |source: &str| json!({"session_id": "h", "hook_event_name": "SessionStart", "source": source});
    let listed = context(&b.hook_with("box2", start("startup")).await);
    has(&listed, &format!("[{kafka}] finding from devbox-1: Kafka [0m consumer lag"));
    lacks(&listed, "Zebra");
    assert_eq!(b.hook_with("box2", start("resume")).await, json!({}));
    assert_eq!(b.hook_with("iso", start("startup")).await, json!({}));

    let log = serde_json::to_string(&b.hub.store.read_log(Some(0), 1000).unwrap()).unwrap();
    has(&log, "\"action\":\"hint\"");
    lacks(&log, "flamingo");
}

#[tokio::test]
async fn a_long_finding_is_shortened_in_search_and_read_in_full_by_its_id() {
    let b = bridge().await;
    let body = format!("{}\nthe end", "word ".repeat(600));
    let id = number(&b.ok("box1", "publish_finding", json!({"title": "Capybara report", "body": body, "to": ["devbox-2"]})).await);
    let found = b.ok("box2", "search_findings", json!({"query": "capybara"})).await;
    has(&found, &format!("finding:{id}"));
    lacks(&found, "the end");
    let path = format!("finding:{id}");
    has(&b.ok("box2", "read_file", json!({"path": path})).await, "the end");
    has(&b.ok("box2", "read_file", json!({"path": path, "limit": 1})).await, "Continue with offset 2");
    b.refused("main", "read_file", json!({"path": path})).await;
    has(&b.ok("box2", "check_inbox", json!({})).await, "the end");
}

#[tokio::test]
async fn status_page_shows_inboxes_and_changes_nothing() {
    let b = bridge().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let app = ui::router(b.hub.clone(), "secret");
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let ask = |method: Method, path: &str| b.http.request(method, format!("{base}{path}"));
    let data = async || ask(Method::GET, "/data").header("x-bridge-key", "secret").send().await.unwrap().json::<Value>().await.unwrap();

    b.call("box1", "publish_finding", json!({"title": "Cold cache", "body": "<b>x</b>", "agent": "claude"})).await;
    b.call("main", "send_message", json!({"to": "devbox-2/copilot", "text": "for copilot"})).await;
    b.call("box1", "ask_private", json!({"question": "Which day?", "reason": "planning"})).await;
    b.call("main", "answer_private", json!({"question": 3, "answer": "HELD ANSWER"})).await;
    config::set_label(&b.home, "devbox-1", " Perf experiments ").unwrap();
    assert!(config::set_label(&b.home, "devbox-1", "two\nlines").is_err());
    assert!(config::set_label(&b.home, "nobody", "x").is_err());

    let before = data().await;
    let find = |data: &Value, name: &str| data["machines"].as_array().unwrap().iter().find(|m| m["name"] == name).unwrap().clone();
    assert_eq!(find(&before, "devbox-1")["label"], "Perf experiments");
    assert_eq!(find(&before, "devbox-1")["unread"], json!([]), "its own finding is not news to it");
    assert_eq!(find(&before, "devbox-2")["unread"], json!([2, 1]));
    assert_eq!(find(&before, "main-pc")["unread"], json!([3, 1]));
    assert_eq!(find(&before, "devbox-3")["inbox"], json!([]), "isolated machines get only replies");
    assert_eq!(find(&before, "devbox-2")["connected"], false);
    assert_eq!(before["pending"], 1);
    assert!(!before.to_string().contains("HELD ANSWER"));
    let one = ask(Method::GET, "/items/1").header("x-bridge-key", "secret").send().await.unwrap().json::<Value>().await.unwrap();
    assert_eq!(one["body"], "<b>x</b>");

    // Looking changed nothing: the agent still gets both items, and only then do they count as read.
    assert_eq!(find(&data().await, "devbox-2")["unread"], json!([2, 1]));
    let inbox = b.call("box2", "check_inbox", json!({"agent": "copilot"})).await.text;
    assert!(inbox.contains("Cold cache") && inbox.contains("for copilot"), "{inbox}");
    b.request(Method::POST, "/ping", b.token("box2")).body("CPC-2").send().await.unwrap();
    let after = data().await;
    assert_eq!(find(&after, "devbox-2")["unread"], json!([]));
    assert_eq!((&find(&after, "devbox-2")["connected"], &find(&after, "devbox-2")["computer"]), (&json!(true), &json!("CPC-2")));
    assert_eq!(after["items"][1]["read"], json!([{"machine": "devbox-2", "agent": "copilot"}]));

    // No key, a wrong key, another site, a rebound name, and anything but reading.
    let status = async |r: RequestBuilder| r.send().await.unwrap().status().as_u16();
    let keyed = |method, path: &str| ask(method, path).header("x-bridge-key", "secret");
    assert_eq!(status(ask(Method::GET, "/data")).await, 401);
    assert_eq!(status(ask(Method::GET, "/items/1")).await, 401);
    assert_eq!(status(ask(Method::GET, "/data").header("x-bridge-key", "wrong")).await, 401);
    assert_eq!(status(keyed(Method::GET, "/data").header("sec-fetch-site", "cross-site")).await, 403);
    assert_eq!(status(keyed(Method::GET, "/data").header("sec-fetch-site", "same-site")).await, 403);
    assert_eq!(status(keyed(Method::GET, "/data").header(header::ORIGIN, "https://example.com")).await, 403);
    assert_eq!(status(keyed(Method::GET, "/data").header(header::HOST, "example.com")).await, 403);
    assert_eq!(status(keyed(Method::POST, "/data")).await, 405);
    assert_eq!(status(keyed(Method::GET, "/items/99")).await, 404);
    let page = ask(Method::GET, "/").send().await.unwrap();
    assert!(page.headers()["content-security-policy"].to_str().unwrap().starts_with("default-src 'none'"));
    assert_eq!(page.headers()["cache-control"], "no-store");
    // The hub's own port, which the tunnel carries, has no page and no overview.
    assert_eq!(b.get("box2", "/data").await.status(), 404);

    // A new token keeps the name, and clearing it works.
    config::add_machine(&b.home, "devbox-1", false).unwrap();
    assert_eq!(Config::load(&b.home).unwrap().machines["devbox-1"].label.as_deref(), Some("Perf experiments"));
    config::set_label(&b.home, "devbox-1", "").unwrap();
    assert_eq!(Config::load(&b.home).unwrap().machines["devbox-1"].label, None);
}

#[tokio::test]
async fn status_page_link_and_taken_port() {
    let b = bridge().await;
    let open = async || {
        let home = b.home.clone();
        tokio::task::spawn_blocking(move || ui::open(&home, true)).await.unwrap()
    };
    assert!(open().await.unwrap_err().to_string().contains("not running"));
    let taken = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = taken.local_addr().unwrap().port();
    assert!(ui::start(&b.home, b.hub.clone(), port - 1).await.unwrap_err().to_string().contains("in use"));
    assert!(open().await.is_err());
    drop(taken);
    assert_eq!(ui::start(&b.home, b.hub.clone(), port - 1).await.unwrap(), port);
    open().await.unwrap();
}
