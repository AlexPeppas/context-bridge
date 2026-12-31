//! Config lives in one JSON file on the main PC. The hub re-reads it on every request,
//! so adding a share or revoking a machine takes effect without a restart.
use std::{collections::BTreeMap, fs, path::{Path, PathBuf}, sync::{Arc, LazyLock}};

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::store::Reader;

const INVITE_MS: i64 = 24 * 3_600_000;

#[derive(Serialize, Deserialize, Clone)]
pub struct Config {
    pub port: u16,
    pub main: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tunnel: Option<String>,
    #[serde(default)]
    pub machines: BTreeMap<String, Machine>,
    #[serde(default)]
    pub shares: BTreeMap<String, Share>,
    /// Keyed by the hash of the invite code.
    #[serde(default)]
    pub invites: BTreeMap<String, Invite>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub token_hash: String,
    #[serde(default)]
    pub isolated: bool,
    /// What the status page calls it. The machine's name stays its identity everywhere else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Share {
    pub path: String,
    pub machines: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Invite {
    pub machine: String,
    #[serde(default)]
    pub isolated: bool,
    pub expires: i64,
}

#[derive(Serialize, Deserialize)]
pub struct Joined {
    pub machine: String,
    pub token: String,
}

/// The machine behind a request, with the config it was checked against.
#[derive(Clone)]
pub struct Caller {
    pub machine: String,
    /// The program that called, as it names itself.
    pub client: Option<String>,
    pub config: Arc<Config>,
}

pub fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).expect("the system has no random source");
    bytes
}

pub fn hash(text: &str) -> String {
    Sha256::digest(text).iter().map(|b| format!("{b:02x}")).collect()
}

fn invite_hash(code: &str) -> String {
    hash(&code.to_uppercase().chars().filter(char::is_ascii_alphanumeric).collect::<String>())
}

pub fn default_home() -> Result<PathBuf> {
    match std::env::var_os("CONTEXT_BRIDGE_HOME").filter(|v| !v.is_empty()) {
        Some(home) => Ok(home.into()),
        None => Ok(std::env::home_dir().context("This account has no home folder.")?.join(".context-bridge")),
    }
}

/// Creates a folder that only this user can open. Windows profile folders already are.
pub fn private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

/// Creates or empties a file that only this user can read.
pub fn private_file(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

pub fn check_name(what: &str, name: &str) -> Result<()> {
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,39}$").unwrap());
    ensure!(NAME.is_match(name) && name != "all", "{what} names use a-z, 0-9 and \"-\", and cannot be \"all\".");
    Ok(())
}

impl Config {
    pub fn load(home: &Path) -> Result<Self> {
        match fs::read(home.join("config.json")) {
            Ok(text) => serde_json::from_slice(&text).with_context(|| format!("Could not read {}", home.join("config.json").display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                bail!("No bridge here yet. Run \"init\" first (looked in {}).", home.display())
            }
            Err(e) => Err(e.into()),
        }
    }

    pub fn save(&self, home: &Path) -> Result<()> {
        private_dir(home)?;
        let tmp = home.join(format!("config.json.{}.tmp", std::process::id()));
        serde_json::to_writer_pretty(private_file(&tmp)?, self)?;
        fs::rename(&tmp, home.join("config.json"))?;
        Ok(())
    }

    pub fn is_isolated(&self, machine: &str) -> bool {
        self.machines.get(machine).is_some_and(|m| m.isolated)
    }

    pub fn reader<'a>(&self, machine: &'a str) -> Reader<'a> {
        Reader { machine, isolated: self.is_isolated(machine) }
    }

    /// The machine an `Authorization` header belongs to. Only hashes are compared, so timing reveals nothing useful.
    pub fn authenticate(&self, header: Option<&str>) -> Option<&str> {
        let token = header?.strip_prefix("Bearer ")?;
        let given = hash(token);
        self.machines.iter().find(|(_, m)| m.token_hash == given).map(|(name, _)| name.as_str())
    }
}

pub fn init(home: &Path, main: &str, port: u16) -> Result<String> {
    check_name("Machine", main)?;
    ensure!(!home.join("config.json").exists(), "A bridge already exists in {}.", home.display());
    Config { port, main: main.into(), tunnel: None, machines: BTreeMap::new(), shares: BTreeMap::new(), invites: BTreeMap::new() }.save(home)?;
    add_machine(home, main, false)
}

/// Creates a machine (or replaces its token) and returns the token. Only the hash is kept.
pub fn add_machine(home: &Path, name: &str, isolated: bool) -> Result<String> {
    check_name("Machine", name)?;
    let mut config = Config::load(home)?;
    let token = URL_SAFE_NO_PAD.encode(random_bytes::<32>());
    let label = config.machines.get(name).and_then(|m| m.label.clone());
    config.machines.insert(name.into(), Machine { token_hash: hash(&token), isolated, label });
    config.save(home)?;
    Ok(token)
}

/// Creates a one-time code that lets a devbox fetch its own token through the tunnel. Only the hash is kept.
pub fn add_invite(home: &Path, name: &str, isolated: bool) -> Result<String> {
    // Letters and digits that are not easily confused: 32 of them, so 16 make 80 random bits.
    const ALPHABET: &[u8; 32] = b"ABCDEFGHJKMNPQRSTVWXYZ0123456789";
    check_name("Machine", name)?;
    let mut config = Config::load(home)?;
    ensure!(name != config.main, "The main PC does not need an invite.");
    let letters = random_bytes::<16>().map(|b| ALPHABET[usize::from(b % 32)] as char);
    let code = letters.chunks(4).map(|c| c.iter().collect::<String>()).collect::<Vec<_>>().join("-");
    config.invites.retain(|_, i| i.machine != name && i.expires > now());
    config.invites.insert(invite_hash(&code), Invite { machine: name.into(), isolated, expires: now() + INVITE_MS });
    config.save(home)?;
    Ok(code)
}

/// Trades an invite code for the machine's token, once. `None` for an unknown, used or expired code.
pub fn redeem_invite(home: &Path, code: &str) -> Result<Option<Joined>> {
    let mut config = Config::load(home)?;
    let Some(invite) = config.invites.remove(&invite_hash(code)) else { return Ok(None) };
    config.save(home)?;
    if invite.expires < now() {
        return Ok(None);
    }
    let token = add_machine(home, &invite.machine, invite.isolated)?;
    Ok(Some(Joined { machine: invite.machine, token }))
}

/// Sets the display name of a machine, or clears it when `label` is blank.
pub fn set_label(home: &Path, name: &str, label: &str) -> Result<()> {
    let label = label.trim();
    ensure!(label.chars().count() <= 40 && crate::plain(label) == label && !label.contains(['\n', '\t']), "A display name is one line of up to 40 characters.");
    let mut config = Config::load(home)?;
    config.machines.get_mut(name).with_context(|| format!("No machine named {name}."))?.label = (!label.is_empty()).then(|| label.into());
    config.save(home)
}

pub fn remove_machine(home: &Path, name: &str) -> Result<()> {
    let mut config = Config::load(home)?;
    ensure!(name != config.main, "The main PC cannot be removed.");
    let invites = config.invites.len();
    config.invites.retain(|_, i| i.machine != name);
    let removed = config.machines.remove(name).is_some();
    ensure!(removed || config.invites.len() < invites, "No machine named {name}.");
    for share in config.shares.values_mut() {
        share.machines.retain(|m| m != name);
    }
    config.save(home)
}

pub fn add_share(home: &Path, name: &str, target: &Path, machines: &[String]) -> Result<()> {
    check_name("Share", name)?;
    let mut config = Config::load(home)?;
    ensure!(!machines.is_empty(), "Say which machines may read it: --machines devbox-1,devbox-2");
    for m in machines {
        ensure!(config.machines.contains_key(m) || config.invites.values().any(|i| i.machine == *m), "No machine named {m}.");
    }
    let path = dunce::canonicalize(target).with_context(|| format!("Could not open {}", target.display()))?;
    let path = path.to_str().context("That path has characters the bridge cannot store.")?.to_owned();
    config.shares.insert(name.into(), Share { path, machines: machines.to_vec() });
    config.save(home)
}

pub fn remove_share(home: &Path, name: &str) -> Result<()> {
    let mut config = Config::load(home)?;
    ensure!(config.shares.remove(name).is_some(), "No share named {name}.");
    config.save(home)
}

pub fn set_tunnel(home: &Path, tunnel: &str) -> Result<()> {
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9.-]{1,80}$").unwrap());
    ensure!(ID.is_match(tunnel), "That is not a tunnel ID.");
    let mut config = Config::load(home)?;
    config.tunnel = Some(tunnel.into());
    config.save(home)
}
