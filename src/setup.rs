//! What a devbox runs: `setup` (also when the program is opened without arguments) and `connect`.
use std::{
    env, fs,
    io::{BufRead, IsTerminal, Write},
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{LazyLock, mpsc},
    thread::{self, sleep},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use regex::Regex;
use reqwest::{StatusCode, blocking::Client};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::config::{self, Joined};

#[derive(Serialize, Deserialize)]
struct Devbox {
    tunnel: String,
    port: u16,
}

fn http() -> Result<Client> {
    // The hub is on this machine's own address, so a company proxy must not get these calls.
    Ok(Client::builder().no_proxy().timeout(Duration::from_secs(10)).build()?)
}

pub fn computer_name() -> String {
    let from_env = env::var("COMPUTERNAME").ok().filter(|n| !n.is_empty());
    let name = from_env.or_else(|| Some(String::from_utf8_lossy(&Command::new("hostname").output().ok()?.stdout).trim().to_owned()));
    name.filter(|n| !n.is_empty()).unwrap_or_else(|| "devbox".into())
}

fn ask(question: &str) -> Result<String> {
    print!("{question}");
    std::io::stdout().flush()?;
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line)?;
    Ok(line.trim().to_owned())
}

/// Opened by double-click, the window would close before anyone could read it.
pub fn pause() {
    if std::io::stdin().is_terminal() {
        let _ = ask("\nPress Enter to close this window.");
    }
}

// ---- the devtunnel command ----

fn find_devtunnel(home: &Path) -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["devtunnel.exe", "devtunnel.cmd"] } else { &["devtunnel"] };
    let mut dirs: Vec<_> = env::var_os("PATH").map(|p| env::split_paths(&p).collect()).unwrap_or_default();
    // winget adds this folder to PATH only for terminals opened later.
    dirs.extend(env::var_os("LOCALAPPDATA").map(|d| Path::new(&d).join("Microsoft/WinGet/Links")));
    dirs.push(home.join("bin"));
    dirs.iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|f| f.is_file())
}

fn powershell(script: &str, variables: &[(&str, &Path)]) -> Result<()> {
    let mut command = Command::new(if cfg!(windows) { "powershell.exe" } else { "pwsh" });
    command.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script]).stdin(Stdio::null());
    // Paths travel as variables, so nothing in them is read as code.
    let status = command.envs(variables.iter().copied()).status().context("Could not start PowerShell")?;
    ensure!(status.success(), "PowerShell reported a failure.");
    Ok(())
}

fn devtunnel(home: &Path) -> Result<PathBuf> {
    if let Some(found) = find_devtunnel(home) {
        return Ok(found);
    }
    ensure!(cfg!(windows), "Install the devtunnel command first: https://learn.microsoft.com/azure/developer/dev-tunnels/get-started");
    println!("Downloading Microsoft's devtunnel command...");
    let file = home.join("bin").join("devtunnel.exe");
    powershell(
        "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
         $new = $env:CB_FILE + '.new.exe'
         Invoke-WebRequest -UseBasicParsing https://aka.ms/TunnelsCliDownload/win-x64 -OutFile $new
         $s = Get-AuthenticodeSignature $new
         if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { Remove-Item $new; throw 'The download is not signed by Microsoft.' }
         Move-Item $new $env:CB_FILE -Force",
        &[("CB_FILE", &file)],
    )
    .context("Could not download devtunnel. Install it yourself (winget install Microsoft.devtunnel), then open this program again.")?;
    Ok(file)
}

/// Runs a command that needs nobody, and gives up on it after a minute instead of waiting without an end.
fn output(program: &Path, args: &[&str]) -> Result<(bool, String)> {
    let shown = format!("\"{}\" {}", program.display(), args.join(" "));
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null());
    let (done, result) = mpsc::channel();
    thread::spawn(move || done.send(command.output()));
    let out = result.recv_timeout(Duration::from_secs(60)).ok().with_context(|| format!("No answer after a minute from {shown}. Run it in a terminal to see why."))?;
    let out = out.with_context(|| format!("Could not run {shown}"))?;
    Ok((out.status.success(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)).trim().to_owned()))
}

/// The line that names the signed-in account, or `None` when signed out.
fn account(program: &Path) -> Result<Option<String>> {
    static IN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\blogged in\b").unwrap());
    static OUT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)not logged in|expired").unwrap());
    let (ok, text) = output(program, &["user", "show"])?;
    Ok((ok && IN.is_match(&text) && !OUT.is_match(&text)).then_some(text))
}

/// Opens the GitHub sign-in and returns the signed-in account.
fn sign_in(program: &Path) -> Result<String> {
    println!("\nSign in to Dev Tunnels with the same GitHub account as on your main PC. A browser opens now.");
    let login = |args: &[&str]| Command::new(program).args(["user", "login", "-g"]).args(args).status().is_ok_and(|s| s.success());
    if !login(&[]) {
        println!("\nThat did not work. Trying a sign-in with a code instead:");
        ensure!(login(&["-d"]), "The GitHub sign-in did not finish. Open this program again to retry.");
    }
    account(program)?.context("Dev Tunnels is not signed in. Open this program again to retry.")
}

fn tunnels_in(list: &str) -> Vec<String> {
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bcontext-bridge-[0-9a-f]{8}(\.[a-z0-9]+)?\b").unwrap());
    let mut found: Vec<_> = ID.find_iter(list).map(|m| m.as_str().to_owned()).collect();
    found.sort();
    found.dedup();
    found
}

fn port_in(list: &str) -> Option<u16> {
    static PORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\s*(\d{2,5})\s+(?:http|https|auto)\b").unwrap());
    PORT.captures(list)?[1].parse().ok()
}

/// install.ps1 names the main PC's tunnel context-bridge-<8 hex digits>, and the list holds only this account's tunnels.
fn find_main_pc(program: &Path, saved: Option<Devbox>) -> Result<Devbox> {
    let list = || {
        let (ok, list) = output(program, &["list"])?;
        ensure!(ok, "Could not list your dev tunnels: {list}");
        Ok(tunnels_in(&list))
    };
    let (mut account, fresh) = match account(program)? {
        Some(account) => (account, false),
        None => (sign_in(program)?, true),
    };
    println!("Dev Tunnels: signed in. Looking for your main PC's tunnel...");
    let mut found = list()?;
    if found.is_empty() && !fresh && !account.to_lowercase().contains("github") {
        println!("The account signed in here has no context bridge tunnel: {account}");
        account = sign_in(program)?;
        found = list()?;
    }
    if let Some(saved) = saved.filter(|s| found.contains(&s.tunnel)) {
        return Ok(saved);
    }
    let tunnel = match found.len() {
        0 => bail!(
            "This account has no context bridge tunnel: {account}\n\
             \"devtunnel user show\" on the main PC shows the account to use. To change the one here, run \"{}\" user login -g, then open this program again.",
            program.display()
        ),
        1 => found.remove(0),
        n => {
            println!("\nYou have more than one main PC:");
            found.iter().enumerate().for_each(|(i, t)| println!("  {}. {t}", i + 1));
            println!("On the right one, \"bridge status\" shows its tunnel.");
            let choice = ask(&format!("Which one? [1-{n}] "))?;
            let index = choice.parse::<usize>().ok().filter(|i| (1..=n).contains(i)).context("That is not one of the numbers.")?;
            found.remove(index - 1)
        }
    };
    let port = port_in(&output(program, &["port", "list", &tunnel])?.1).unwrap_or(8787);
    Ok(Devbox { tunnel, port })
}

// ---- setup ----

/// Puts this program where it stays, because the opened file may be in Downloads.
fn install_self(home: &Path) -> Result<PathBuf> {
    let bin = home.join("bin");
    config::private_dir(home)?;
    config::private_dir(&bin)?;
    let target = bin.join(if cfg!(windows) { "bridge.exe" } else { "bridge" });
    let current = env::current_exe()?;
    if target.exists() && dunce::canonicalize(&target)? == dunce::canonicalize(&current)? {
        return Ok(target);
    }
    let program = fs::read(&current)?;
    if fs::read(&target).is_ok_and(|installed| installed == program) {
        return Ok(target);
    }
    let (new, old) = (bin.join("bridge.new"), bin.join("bridge.old"));
    fs::copy(&current, &new)?;
    let had_one = target.exists();
    if had_one {
        // Windows cannot overwrite a running program, but it can rename one.
        fs::rename(&target, &old)?;
    }
    if let Err(e) = fs::rename(&new, &target) {
        if had_one {
            fs::rename(&old, &target)?;
        }
        return Err(e).with_context(|| format!("Could not put the program in {}. Security software may have removed it", bin.display()));
    }
    Ok(target)
}

/// Starts `connect` in its own small window, now and at each sign-in to Windows.
fn start_connection(home: &Path, program: &Path) -> Result<()> {
    #[cfg(not(windows))]
    {
        let log = fs::File::create(home.join("connect.log"))?;
        let mut command = Command::new(program);
        command.arg("connect").stdin(Stdio::null()).stdout(log.try_clone()?).stderr(log);
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        command.spawn()?;
        println!("After a reboot, run \"{}\" connect to reconnect.", program.display());
        Ok(())
    }
    #[cfg(windows)]
    {
        let _ = home;
        powershell(
            "$ErrorActionPreference = 'Stop'
             try {
               $s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Startup')) 'Context bridge.lnk'))
               $s.TargetPath = $env:CB_PROGRAM; $s.Arguments = 'connect'; $s.WindowStyle = 7; $s.Save()
             } catch { Write-Warning ('This devbox will not reconnect by itself after a reboot; open the program again then. ' + $_) }
             Start-Process -FilePath $env:CB_PROGRAM -ArgumentList 'connect' -WindowStyle Minimized",
            &[("CB_PROGRAM", program)],
        )
        .context("Could not start the connection to the main PC")
    }
}

fn hub_answers(http: &Client, base: &str) -> bool {
    http.post(format!("{base}/hook")).body("{}").send().is_ok_and(|r| r.status() == StatusCode::UNAUTHORIZED)
}

fn token_file(home: &Path) -> PathBuf {
    home.join("curl.txt") // written by connect.ps1 too, for the agents' hooks
}

fn saved_token(home: &Path) -> Option<String> {
    let text = fs::read_to_string(token_file(home)).ok()?;
    Some(text.split_once("Bearer ")?.1.split(['"', '\n', '\r']).next()?.to_owned())
}

/// Asks to join and waits for the person to approve in the hub window.
fn join(http: &Client, base: &str) -> Result<Joined> {
    let secret = URL_SAFE_NO_PAD.encode(config::random_bytes::<32>());
    let reply = http.post(format!("{base}/pair")).json(&json!({"secret": secret, "computer": computer_name()})).send()?;
    if matches!(reply.status(), StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND) {
        bail!("The main PC runs an older context bridge. Update it there (git pull, then install.ps1 main), then open this program again.");
    }
    let (ok, code) = (reply.status().is_success(), reply.text()?);
    ensure!(ok, "The main PC refused: {code}");
    println!("\n  On your main PC, in the hub window, type:   approve {code}\n\nTo choose the name yourself: approve {code} devbox-2\nWaiting (10 minutes at most)...");
    let mut failures = 0;
    loop {
        sleep(Duration::from_secs(2));
        let reply = match http.post(format!("{base}/pair/status")).body(secret.clone()).send() {
            Ok(reply) => reply,
            Err(e) if failures >= 30 => return Err(e).context("Lost the connection to the main PC"),
            Err(_) => {
                failures += 1;
                continue;
            }
        };
        failures = 0;
        match reply.status() {
            StatusCode::ACCEPTED => {}
            StatusCode::OK => return Ok(reply.json()?),
            _ => bail!("Not approved: {}", reply.text()?),
        }
    }
}

/// Runs the embedded connect.ps1, which registers the bridge with the agents on this machine.
fn connect_agents(home: &Path, name: &str, token: &str, port: u16) -> Result<()> {
    let dir = home.join("setup");
    config::private_dir(&dir)?;
    let file = dir.join("connect-agents.ps1");
    config::private_file(&file)?.write_all(crate::setup_script(name, token, port).as_bytes())?;
    let result = powershell("& $env:CB_SCRIPT; exit 0", &[("CB_SCRIPT", &file)]);
    fs::remove_file(&file)?; // it holds the token
    result.context("Could not connect the agents on this machine")
}

pub fn setup(home: &Path) -> Result<()> {
    ensure!(!home.join("config.json").exists(), "This is the main PC. Open this program on a devbox instead.");
    println!("Context bridge {}: connecting this devbox to your main PC.\n", env!("CARGO_PKG_VERSION"));
    let program = install_self(home)?;
    let devtunnel = devtunnel(home)?;
    let settings = home.join("devbox.json");
    let saved = fs::read(&settings).ok().and_then(|text| serde_json::from_slice(&text).ok());
    let devbox = find_main_pc(&devtunnel, saved)?;
    fs::write(&settings, serde_json::to_vec_pretty(&devbox)?)?;
    println!("Connecting through {}. This can take a minute...", devbox.tunnel);
    start_connection(home, &program)?;

    let (http, base) = (http()?, format!("http://127.0.0.1:{}", devbox.port));
    let started = Instant::now();
    while !hub_answers(&http, &base) {
        ensure!(
            started.elapsed() < Duration::from_secs(60),
            "The main PC did not answer through the tunnel {}. Check that its hub and tunnel windows are open. Here, close any older \"devtunnel connect\" window. The small \"connect\" window here shows the tunnel's own messages.",
            devbox.tunnel
        );
        sleep(Duration::from_secs(1));
    }
    println!("Main PC found.");

    let name_file = home.join("name.txt");
    let joined = saved_token(home).zip(fs::read_to_string(&name_file).ok());
    let joined = joined.filter(|(token, _)| http.post(format!("{base}/ping")).bearer_auth(token).send().is_ok_and(|r| r.status().is_success()));
    let Joined { machine, token } = match joined {
        Some((token, name)) => Joined { machine: name.trim().into(), token },
        None => {
            let joined = join(&http, &base)?;
            // Saved before anything else can fail, because the main PC gives it out only once. Same format as connect.ps1.
            let text = format!("header = \"Authorization: Bearer {}\"\nsilent\nnoproxy = \"127.0.0.1\"\n", joined.token);
            config::private_file(&token_file(home))?.write_all(text.as_bytes())?;
            fs::write(&name_file, &joined.machine)?;
            joined
        }
    };
    connect_agents(home, &machine, &token, devbox.port)?;
    println!("\nREADY: {machine} is connected to the main PC. Restart open agent sessions so they see the bridge.");
    println!("No folders are shared with a new devbox yet. On the main PC: bridge share <name> <folder> --machines {machine}");
    Ok(())
}

// ---- connect ----

/// Ends `devtunnel connect` when this process stops waiting for it.
struct Tunnel(Child);

impl Drop for Tunnel {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Keeps the tunnel to the main PC open and tells the hub each minute that this devbox is there.
/// The newest `connect` wins: an older one sees another id in the file and stops.
pub fn connect(home: &Path) -> Result<()> {
    let text = fs::read(home.join("devbox.json")).context("This devbox is not set up yet. Open the program without arguments first.")?;
    let devbox: Devbox = serde_json::from_slice(&text)?;
    let program = find_devtunnel(home).context("The devtunnel command is missing. Open the program without arguments to install it.")?;
    let (id_file, id) = (home.join("connect.id"), config::now().to_string() + &std::process::id().to_string());
    fs::write(&id_file, &id)?;
    let replaced = || fs::read_to_string(&id_file).is_ok_and(|now| now != id);
    let (http, ping, computer) = (http()?, format!("http://127.0.0.1:{}/ping", devbox.port), computer_name());
    println!("Context bridge: keeps this devbox connected to your main PC. Leave this window open; you can minimize it.");

    let mut tunnel: Option<Tunnel> = None;
    let (mut wait, mut next_start, mut next_ping) = (5, Instant::now(), Instant::now());
    let (mut last_answer, mut port_taken) = (Instant::now(), false);
    while !replaced() {
        if tunnel.as_mut().is_some_and(|t| !matches!(t.0.try_wait(), Ok(None))) {
            println!("The tunnel stopped. Trying again in {wait} seconds. If this keeps happening, open the program again to sign in.");
            tunnel = None;
            next_start = Instant::now() + Duration::from_secs(wait);
            wait = (wait * 2).min(60);
        }
        // A taken port means another tunnel is still open here, such as one from start.ps1. Take over when it closes.
        if tunnel.is_none() && Instant::now() >= next_start {
            if TcpListener::bind((Ipv4Addr::LOCALHOST, devbox.port)).is_ok() {
                // It keeps this window's keyboard input, as when a person runs it.
                tunnel = Some(Tunnel(Command::new(&program).args(["connect", &devbox.tunnel]).spawn()?));
                last_answer = Instant::now();
                next_ping = Instant::now() + Duration::from_secs(5);
                port_taken = false;
            } else if !port_taken {
                println!("Another program uses port {}, probably an older \"devtunnel connect\" window. This one takes over when that closes.", devbox.port);
                port_taken = true;
            }
        }
        if Instant::now() >= next_ping {
            next_ping = Instant::now() + Duration::from_secs(60);
            let request = http.post(&ping).bearer_auth(saved_token(home).unwrap_or_default()).body(computer.clone());
            if request.send().is_ok() {
                (last_answer, wait) = (Instant::now(), 5);
            } else if last_answer.elapsed() > Duration::from_secs(300) && tunnel.take().is_some() {
                println!("The main PC has not answered for 5 minutes. Opening the tunnel again.");
            }
        }
        sleep(Duration::from_secs(1));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_devtunnel_lists() {
        let list = "Found 2 tunnels.\n\nTunnel ID                      Host Connections     Labels     Ports\ncontext-bridge-0a1b2c3d.usw2   1                               1\nother-thing.usw2               0                               1\n";
        assert_eq!(tunnels_in(list), ["context-bridge-0a1b2c3d.usw2"]);
        assert!(tunnels_in("context-bridge-itest-0a1b2c3d.usw2").is_empty());
        assert_eq!(port_in("Found 1 tunnel port.\n\nPort Number  Protocol  Current Connections\n9001         http      0\n"), Some(9001));
        assert_eq!(port_in("No ports."), None);
    }
}
