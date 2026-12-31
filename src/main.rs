//! Context bridge: the commands a person runs on the main PC.
mod config;
mod files;
mod hints;
mod hub;
mod pairing;
mod setup;
mod store;
#[cfg(test)]
mod tests;
mod tools;
mod ui;

use std::{io::Write, net::Ipv4Addr, path::{Path, PathBuf}, sync::LazyLock};

use anyhow::{Context, Result};
use clap::{Args, Parser, Subcommand};
use regex::Regex;
use serde_json::json;

use config::Config;
use hub::Hub;
use store::Store;

#[derive(Parser)]
#[command(name = "bridge", version, about = "Context bridge. On a devbox, open it without a command. The other commands are for the main PC.",
    after_help = "In the hub window: machines, pending, approve <question or code>, deny <question or code>")]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Args)]
struct NewMachine {
    name: String,
    /// It sees broadcasts from nobody and gets only replies to its own messages
    #[arg(long)]
    isolated: bool,
    /// Print JSON, for scripts
    #[arg(long)]
    json: bool,
}

#[derive(Subcommand)]
enum Command {
    /// Connect this devbox to the main PC (the same as no command)
    Setup,
    /// Keep this devbox connected (setup starts this by itself)
    Connect,
    /// Create the bridge
    Init {
        #[arg(long, default_value = "main-pc")]
        name: String,
        #[arg(long, default_value_t = 8787, value_parser = clap::value_parser!(u16).range(1..))]
        port: u16,
        #[arg(long)]
        json: bool,
    },
    /// Run it (leave this open)
    Hub,
    /// Print a one-time install command for a devbox
    Invite(NewMachine),
    /// Add a devbox by hand, or give it a new token (--json also prints the token, for tests)
    AddMachine(NewMachine),
    /// Open the status page: machines, inboxes and unread messages. The hub must be running
    Ui {
        /// Print the link instead of opening it. The link holds a key, so keep it on this PC
        #[arg(long)]
        link: bool,
    },
    /// Give a machine a display name on the status page (leave it out to clear it)
    Rename {
        name: String,
        #[arg(default_value = "")]
        label: String,
    },
    /// Revoke a devbox
    RemoveMachine { name: String },
    /// Let machines read a folder or file
    Share {
        name: String,
        path: PathBuf,
        /// e.g. devbox-1,devbox-2
        #[arg(long, value_delimiter = ',', required = true)]
        machines: Vec<String>,
    },
    /// Stop sharing it
    Unshare { name: String },
    /// Show machines, invites and shares
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Set the dev tunnel that invites point to
    SetTunnel { id: String },
    /// Show who called what, and whether it was allowed
    Log {
        #[arg(long)]
        json: bool,
        /// Only entries after this one
        #[arg(long)]
        after: Option<i64>,
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
}

fn main() {
    let command = Cli::parse().command;
    let opened = command.is_none();
    let result = run(command.unwrap_or(Command::Setup));
    if let Err(e) = &result {
        eprintln!("{e:#}");
    }
    if opened {
        setup::pause();
    }
    if result.is_err() {
        std::process::exit(1);
    }
}

fn run(command: Command) -> Result<()> {
    let home = config::default_home()?;
    match command {
        Command::Setup => setup::setup(&home),
        Command::Connect => setup::connect(&home),
        Command::Init { name, port, json } => {
            let token = config::init(&home, &name, port)?;
            write_setup(&home, &name, &token, json)
        }
        Command::Hub => run_hub(home),
        Command::Invite(machine) => invite(&home, &machine),
        Command::AddMachine(NewMachine { name, isolated, json }) => {
            let token = config::add_machine(&home, &name, isolated)?;
            write_setup(&home, &name, &token, json)
        }
        Command::Ui { link } => ui::open(&home, link),
        Command::Rename { name, label } => {
            config::set_label(&home, &name, &label)?;
            println!("The status page now shows {name} as {}.", if label.trim().is_empty() { &name } else { label.trim() });
            Ok(())
        }
        Command::RemoveMachine { name } => {
            config::remove_machine(&home, &name)?;
            println!("Revoked {name}.");
            Ok(())
        }
        Command::Share { name, path, machines } => {
            let machines: Vec<_> = machines.iter().map(|m| m.trim().to_owned()).filter(|m| !m.is_empty()).collect();
            config::add_share(&home, &name, &path, &machines)?;
            println!("Shared \"{name}\" read-only with {}.", machines.join(", "));
            Ok(())
        }
        Command::Unshare { name } => {
            config::remove_share(&home, &name)?;
            println!("Stopped sharing {name}.");
            Ok(())
        }
        Command::Status { json } => status(&Config::load(&home)?, json),
        Command::SetTunnel { id } => config::set_tunnel(&home, &id),
        Command::Log { json, after, limit } => log(&home, json, after, limit),
    }
}

/// connect.ps1 with its parameters filled in, to run once on a machine that has no invite.
/// tests/integration/box-template.ps1 finds and replaces the "$token = '...'" and "$port = ..." lines.
fn setup_script(name: &str, token: &str, port: u16) -> String {
    let (_, after) = include_str!("../connect.ps1").split_once("\nparam(").expect("connect.ps1 has a param line");
    let (_, body) = after.split_once('\n').expect("connect.ps1 continues after the param line");
    format!(
        "# Context bridge setup for {name}. Contains a secret token: delete this file after running it.\n\
         $name = '{name}'\n$token = '{token}'\n$port = {port}\n{body}"
    )
}

fn write_setup(home: &Path, name: &str, token: &str, json: bool) -> Result<()> {
    let dir = home.join("setup");
    config::private_dir(&dir)?;
    let file = dir.join(format!("{name}.ps1"));
    config::private_file(&file)?.write_all(setup_script(name, token, Config::load(home)?.port).as_bytes())?;
    if json {
        println!("{}", json!({"machine": name, "token": token, "script": file}));
    } else {
        println!("Setup script for {name}: {}\nRun it once on {name}, then delete it. It contains that machine's token.", file.display());
    }
    Ok(())
}

fn invite(home: &Path, machine: &NewMachine) -> Result<()> {
    let config = Config::load(home)?;
    let tunnel = config.tunnel.context("No dev tunnel yet. Run install.ps1 main first.")?;
    let name = &machine.name;
    let invite = format!("{}@{tunnel}:{}", config::add_invite(home, name, machine.isolated)?, config.port);
    let command = format!("powershell -ExecutionPolicy Bypass -File .\\install.ps1 devbox -Invite {invite}");
    if machine.json {
        println!("{}", json!({"machine": name, "invite": invite, "command": command}));
        return Ok(());
    }
    println!(
        "Give this to an agent on {name}, or run the command there yourself. The invite works once, for 24 hours.

Clone {} (or pull it if it is already there). From that folder, run:
{command}
If it prints ACTION NEEDED, show me that text and wait for me. When it says the machine is ready, tell me to restart open agent sessions.",
        env!("CARGO_PKG_REPOSITORY")
    );
    Ok(())
}

fn status(config: &Config, json: bool) -> Result<()> {
    let invited: Vec<_> = config.invites.values().filter(|i| i.expires > config::now()).map(|i| i.machine.as_str()).collect();
    if json {
        let machines: Vec<_> = config.machines.iter().map(|(name, m)| json!({"name": name, "isolated": m.isolated})).collect();
        println!(
            "{}",
            json!({"main": config.main, "port": config.port, "tunnel": config.tunnel, "invited": invited, "shares": config.shares, "machines": machines})
        );
        return Ok(());
    }
    let or = |list: String, none: &str| if list.is_empty() { none.to_owned() } else { list };
    println!("Tunnel: {}\nInvited, not joined: {}\nMachines:", config.tunnel.as_deref().unwrap_or("none"), or(invited.join(", "), "none"));
    for (name, machine) in &config.machines {
        let main = if *name == config.main { " (main)" } else { "" };
        println!("  {name}{main}{}", if machine.isolated { " (isolated)" } else { "" });
    }
    println!("Shares:");
    for (name, share) in &config.shares {
        println!("  {name}: {} -> {}", share.path, or(share.machines.join(", "), "main only"));
    }
    Ok(())
}

fn log(home: &Path, json: bool, after: Option<i64>, limit: usize) -> Result<()> {
    Config::load(home)?;
    for row in Store::open(home)?.read_log(after, limit)? {
        if json {
            println!("{}", serde_json::to_string(&row)?);
            continue;
        }
        let at = chrono::DateTime::parse_from_rfc3339(&row.at)?.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M:%S");
        let agent = row.agent.map(|a| format!("/{a}")).unwrap_or_default();
        let refused = row.error.map(|e| format!("  REFUSED: {e}")).unwrap_or_default();
        println!("{}", plain(&format!("{at}  {}{agent}  {}  {}{refused}", row.machine.as_deref().unwrap_or("unknown"), row.action, row.detail)));
    }
    Ok(())
}

/// Other machines wrote this text, so drop control characters that could redraw the window.
fn plain(text: &str) -> String {
    static CONTROL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{C}--[\n\t]]").unwrap());
    CONTROL.replace_all(text, "").into_owned()
}

fn show_pending(store: &Store) {
    match store.pending_answers() {
        Err(e) => println!("{e:#}"),
        Ok(waiting) if waiting.is_empty() => println!("Nothing is waiting for approval."),
        Ok(waiting) => {
            for w in waiting {
                let (q, id) = (&w.question, w.question.id);
                println!(
                    "\n=== {}/{} asks (question {id}) ===\n{}\n--- Proposed answer from {} ---\n{}\n--- Type \"approve {id}\" to send it, or \"deny {id}\" ---",
                    plain(&q.from_machine), plain(&q.from_agent), plain(&q.body), plain(&w.answered_by), plain(&w.answer)
                );
            }
        }
    }
}

fn show_machines(hub: &Hub) {
    let seen = hub.seen.lock().unwrap_or_else(|e| e.into_inner());
    if seen.is_empty() {
        println!("No devbox program has reported since the hub started.");
    }
    for (name, (at, computer)) in seen.iter() {
        let seconds = at.elapsed().as_secs();
        let state = if seconds < hub::CONNECTED_SECONDS { "connected".into() } else { format!("last seen {} minutes ago", seconds / 60) };
        println!("  {name} ({computer}): {state}");
    }
}

fn run_hub(home: PathBuf) -> Result<()> {
    let port = Config::load(&home)?.port;
    let hub = Hub::open(home.clone(), show_pending)?;
    tokio::runtime::Runtime::new()?.block_on(async {
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await.with_context(|| format!("Could not listen on port {port}"))?;
        println!("Context bridge hub on http://127.0.0.1:{port} (this PC only; devboxes arrive through the dev tunnel).");
        // The page is an extra: the hub runs without it.
        match ui::start(&home, hub.clone(), port).await {
            Ok(page) => println!("Status page on port {page} (this PC only). Open it with: bridge ui"),
            Err(e) => println!("No status page: {e:#}"),
        }
        if !hub.store.pending_answers()?.is_empty() {
            show_pending(&hub.store);
        }
        let window = hub.clone();
        std::thread::spawn(move || read_window(&window));
        hub::serve(hub, listener).await
    })
}

/// Approval is typed here and nowhere else, so an agent cannot give it through a tool or a command.
fn read_window(hub: &Hub) {
    for line in std::io::stdin().lines().map_while(Result::ok) {
        let words: Vec<_> = line.split_whitespace().collect();
        // Question numbers have only digits, and pairing codes only letters.
        let decision = |id: &str, options: &[&str], approve: bool| match id.parse() {
            Ok(id) => match hub.decide(id, approve) {
                Ok(()) => println!("Question {id}: {}.", if approve { "answer sent" } else { "declined" }),
                Err(e) => println!("{e:#}"),
            },
            Err(_) => match hub.admit(id, options, approve) {
                Ok(name) => println!("{name}: {}.", if approve { "approved, joining now" } else { "declined" }),
                Err(e) => println!("{e:#}"),
            },
        };
        match words[..] {
            [] => {}
            ["pending", ..] => {
                show_pending(&hub.store);
                hub.pairing.waiting().iter().for_each(|c| println!("\"{c}\" wants to join: approve <the code shown on that devbox>"));
            }
            ["machines", ..] => show_machines(hub),
            ["approve", id, ref options @ ..] => decision(id, options, true),
            ["deny", id, ..] => decision(id, &[], false),
            _ => println!("Commands: machines, pending, approve <question or code>, deny <question or code>"),
        }
    }
}
