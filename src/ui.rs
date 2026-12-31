//! The status page: every machine's inbox, shown like a messaging app. Read-only, and only on the main PC.
//! It has its own port because the dev tunnel carries the hub's port to every devbox.
use std::{fs, io::Write, net::Ipv4Addr, path::{Path as FilePath, PathBuf}, process::{Command, Stdio}, sync::Arc};

use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use tokio::net::TcpListener;

use crate::{
    config::{hash, now, private_file, random_bytes},
    hub::{CONNECTED_SECONDS, Hub, has_local_host},
    store::Listed,
};

/// Items the page shows, and how much of each before the person opens it.
const ITEMS: i64 = 400;
const PREVIEW: usize = 420;
const KEY_HEADER: &str = "x-bridge-key";

struct Page {
    hub: Arc<Hub>,
    key_hash: String,
}

fn link_file(home: &FilePath) -> PathBuf {
    home.join("status-page.txt")
}

/// Serves the page on the port after the hub's, and saves a link that `bridge ui` opens. Returns the port.
pub async fn start(home: &FilePath, hub: Arc<Hub>, hub_port: u16) -> Result<u16> {
    let _ = fs::remove_file(link_file(home)); // an old key opens nothing
    let port = hub_port.checked_add(1).context("there is no port after the hub's.")?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await.with_context(|| format!("port {port} is in use"))?;
    let port = listener.local_addr()?.port();
    let key = URL_SAFE_NO_PAD.encode(random_bytes::<32>());
    // After the "#", so the browser never sends it as part of an address. The page removes it from the address bar.
    private_file(&link_file(home))?.write_all(format!("http://127.0.0.1:{port}/#{key}").as_bytes())?;
    let app = router(hub, &key);
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            eprintln!("Status page error: {e:#}");
        }
    });
    Ok(port)
}

pub fn router(hub: Arc<Hub>, key: &str) -> Router {
    let page = Arc::new(Page { hub, key_hash: hash(key) });
    let asset = |kind: &'static str, text: &'static str| get(move || async move { ([(header::CONTENT_TYPE, kind)], text) });
    Router::new()
        .route("/data", get(data))
        .route("/items/{id}", get(item))
        .layer(middleware::from_fn_with_state(page.clone(), check_key))
        // These hold no data, so they need no key.
        .route("/", asset("text/html; charset=utf-8", include_str!("ui/page.html")))
        .route("/page.css", asset("text/css; charset=utf-8", include_str!("ui/page.css")))
        .route("/page.js", asset("text/javascript; charset=utf-8", include_str!("ui/page.js")))
        .layer(middleware::from_fn(guard))
        .with_state(page)
}

/// Lets in only this PC's own page, only to read, and tells the browser to keep everything else out of it.
async fn guard(request: Request, next: Next) -> Response {
    let headers = request.headers();
    // Browsers say where a request comes from: "none" is the person opening the link.
    let own_page = headers.get("sec-fetch-site").is_none_or(|site| site == "same-origin" || site == "none");
    let mut response = if request.method() != Method::GET {
        (StatusCode::METHOD_NOT_ALLOWED, "Read-only").into_response()
    } else if !has_local_host(headers) || headers.contains_key(header::ORIGIN) || !own_page {
        (StatusCode::FORBIDDEN, "Forbidden").into_response()
    } else {
        next.run(request).await
    };
    let policy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; \
                  base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    for (name, value) in [
        ("content-security-policy", policy),
        ("cache-control", "no-store"),
        ("cross-origin-opener-policy", "same-origin"),
        ("cross-origin-resource-policy", "same-origin"),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
    ] {
        response.headers_mut().insert(name, HeaderValue::from_static(value));
    }
    response
}

/// Only hashes are compared, so timing reveals nothing useful.
async fn check_key(State(page): State<Arc<Page>>, headers: HeaderMap, request: Request, next: Next) -> Response {
    if headers.get(KEY_HEADER).and_then(|k| k.to_str().ok()).is_none_or(|k| hash(k) != page.key_hash) {
        return (StatusCode::UNAUTHORIZED, "Open this page with: bridge ui").into_response();
    }
    next.run(request).await
}

async fn reply(work: impl FnOnce() -> Result<Option<Value>> + Send + 'static) -> Response {
    match tokio::task::spawn_blocking(work).await.map_err(anyhow::Error::from).and_then(|r| r) {
        Ok(Some(value)) => Json(value).into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, "No such item").into_response(),
        Err(e) => {
            eprintln!("Status page error: {e:#}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Status page error").into_response()
        }
    }
}

async fn data(State(page): State<Arc<Page>>) -> Response {
    reply(move || overview(&page.hub).map(Some)).await
}

/// The whole text of one item, for "Show all".
async fn item(State(page): State<Arc<Page>>, Path(id): Path<i64>) -> Response {
    reply(move || Ok(page.hub.store.item(id)?.map(|i| json!({"body": i.body, "evidence": i.evidence})))).await
}

fn overview(hub: &Hub) -> Result<Value> {
    let config = hub.config()?;
    let mut last = hub.store.last_logged()?;
    for (name, at) in hub.active.lock().unwrap_or_else(|e| e.into_inner()).iter() {
        let latest = last.entry(name.clone()).or_default();
        *latest = (*latest).max(*at);
    }
    let seen = hub.seen.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mut machines = Vec::new();
    for (name, machine) in &config.machines {
        let inbox = hub.store.inbox_ids(config.reader(name))?;
        let unread: Vec<_> = inbox.iter().filter(|(_, unread)| *unread).map(|(id, _)| id).collect();
        let report = seen.get(name);
        machines.push(json!({
            "name": name,
            "label": machine.label,
            "main": *name == config.main,
            "isolated": machine.isolated,
            "computer": report.map(|(_, computer)| computer),
            // The hub runs on the main PC. Other machines count only while their program reports.
            "connected": *name == config.main || report.is_some_and(|(at, _)| at.elapsed().as_secs() < CONNECTED_SECONDS),
            "last": last.get(name),
            "inbox": inbox.iter().map(|(id, _)| id).collect::<Vec<_>>(),
            "unread": unread,
        }));
    }
    let items: Vec<_> = hub.store.list_all(ITEMS)?.iter().map(listed).collect();
    // Only how many answers wait. Their text stays in the hub window until the person approves it.
    Ok(json!({"now": now(), "pending": hub.store.pending_answers()?.len(), "machines": machines, "items": items}))
}

fn listed(Listed { item: i, to, read_by, files }: &Listed) -> Value {
    let cut = i.body.chars().nth(PREVIEW).is_some();
    json!({
        "id": i.id, "at": i.at, "kind": i.kind.name(), "from": i.from_machine, "agent": i.from_agent, "to": to, "read": read_by,
        "title": i.title, "body": i.body.chars().take(PREVIEW).collect::<String>(),
        "cut": cut, "more": cut || i.evidence.is_some(),
        "confidence": i.confidence, "tags": i.tags, "git": i.git, "files": files, "replyTo": i.reply_to,
    })
}

/// `bridge ui`: opens the page in the person's browser.
pub fn open(home: &FilePath, print: bool) -> Result<()> {
    let link = fs::read_to_string(link_file(home)).ok().context("The status page is not running. It runs on the main PC while the hub window is open.")?;
    let (address, key) = link.split_once('#').context("The saved link is damaged. Restart the hub.")?;
    let http = reqwest::blocking::Client::builder().no_proxy().build()?;
    let answer = http.get(format!("{address}data")).header(KEY_HEADER, key).send();
    ensure!(answer.is_ok_and(|r| r.status().is_success()), "The status page does not answer. Check that the hub window is open.");
    if print {
        println!("{link}");
        return Ok(());
    }
    let mut command = if cfg!(windows) {
        let mut c = Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler");
        c
    } else {
        Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" })
    };
    let started = command.arg(&link).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    ensure!(started.is_ok_and(|s| s.success()), "Could not open a browser. Run \"bridge ui --link\" and open the link it prints on this PC.");
    println!("Opened the status page in your browser.");
    Ok(())
}
