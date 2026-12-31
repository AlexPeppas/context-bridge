//! How a new devbox joins without an invite: it asks, shows a code, and the person types that code in the hub window.
//! Requests live in memory only. A token is made when the approved devbox collects it, so none waits here.
use std::{path::Path, sync::{Mutex, MutexGuard}};

use anyhow::{Result, ensure};

use crate::config::{self, Config, Joined};

const MAX_WAITING: usize = 5;
const EXPIRES_MS: i64 = 10 * 60_000;

struct Request {
    /// Made by the devbox. Only who holds it can collect the token; the code alone is not enough.
    secret_hash: String,
    code: String,
    computer: String,
    expires: i64,
    approved: Option<(String, bool)>,
}

pub enum Outcome {
    Waiting,
    Joined(Joined),
    Gone,
}

#[derive(Default)]
pub struct Pairing(Mutex<Vec<Request>>);

/// A machine name made from a computer name, such as "cpc-alex-1x2y" from "CPC-alex_1X2Y".
fn name_from(computer: &str) -> String {
    let name: String = computer.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).take(40).collect();
    name.trim_matches('-').to_owned()
}

impl Pairing {
    fn live(&self) -> MutexGuard<'_, Vec<Request>> {
        let mut requests = self.0.lock().unwrap_or_else(|e| e.into_inner());
        requests.retain(|r| r.expires > config::now());
        requests
    }

    /// Registers a request and returns the code to show on the devbox.
    pub fn ask(&self, secret: &str, computer: &str) -> Result<String> {
        // Letters only, so a code is never mistaken for a question number. No I, L or O.
        const LETTERS: &[u8; 23] = b"ABCDEFGHJKMNPQRSTUVWXYZ";
        ensure!((32..=200).contains(&secret.len()), "The secret has the wrong length.");
        let mut requests = self.live();
        let secret_hash = config::hash(secret);
        requests.retain(|r| r.secret_hash != secret_hash && r.computer != computer);
        ensure!(requests.len() < MAX_WAITING, "Too many devboxes are waiting to join. Try again in 10 minutes.");
        let code = loop {
            let code: String = config::random_bytes::<4>().map(|b| LETTERS[usize::from(b) % LETTERS.len()] as char).iter().collect();
            if requests.iter().all(|r| r.code != code) {
                break code;
            }
        };
        requests.push(Request { secret_hash, code: code.clone(), computer: computer.into(), expires: config::now() + EXPIRES_MS, approved: None });
        Ok(code)
    }

    /// What the person typed after "approve": the code, then optionally a name, "isolated" and "replace".
    /// Returns the machine name.
    pub fn approve(&self, home: &Path, code: &str, options: &[&str]) -> Result<String> {
        let (mut name, mut isolated, mut replace) = (None, false, false);
        for option in options {
            match *option {
                "isolated" => isolated = true,
                "replace" => replace = true,
                other => {
                    ensure!(name.is_none(), "Use: approve <code> [name] [isolated] [replace]");
                    name = Some(other.to_owned());
                }
            }
        }
        let mut requests = self.live();
        let request = requests.iter_mut().find(|r| r.approved.is_none() && r.code.eq_ignore_ascii_case(code));
        let Some(request) = request else { anyhow::bail!("No devbox is waiting with the code {}.", crate::plain(code)) };
        let name = name.unwrap_or_else(|| name_from(&request.computer));
        config::check_name("Machine", &name)?;
        let config = Config::load(home)?;
        ensure!(name != config.main, "{name} is the main PC. Choose another name: approve {code} <name>");
        ensure!(
            replace || !config.machines.contains_key(&name),
            "There already is a machine named {name}. For a new machine, choose another name: approve {code} <name>\n\
             To give this devbox that name, its shares and its messages, and cut off the machine that has it now: approve {code} {name} replace"
        );
        // An isolated machine stays isolated when it is replaced, even if the person does not think of saying so.
        request.approved = Some((name.clone(), isolated || config.is_isolated(&name)));
        Ok(name)
    }

    /// Refuses a request and returns the computer name.
    pub fn deny(&self, code: &str) -> Result<String> {
        let mut requests = self.live();
        let Some(at) = requests.iter().position(|r| r.code.eq_ignore_ascii_case(code)) else {
            anyhow::bail!("No devbox is waiting with the code {}.", crate::plain(code))
        };
        Ok(requests.remove(at).computer)
    }

    /// Gives the devbox its token once it is approved. Works once.
    pub fn collect(&self, home: &Path, secret: &str) -> Result<Outcome> {
        let mut requests = self.live();
        let secret_hash = config::hash(secret);
        let Some(at) = requests.iter().position(|r| r.secret_hash == secret_hash) else { return Ok(Outcome::Gone) };
        if requests[at].approved.is_none() {
            return Ok(Outcome::Waiting);
        }
        let Some((machine, isolated)) = requests.remove(at).approved else { return Ok(Outcome::Gone) };
        let token = config::add_machine(home, &machine, isolated)?;
        Ok(Outcome::Joined(Joined { machine, token }))
    }

    /// The computers still waiting for the person.
    pub fn waiting(&self) -> Vec<String> {
        self.live().iter().filter(|r| r.approved.is_none()).map(|r| r.computer.clone()).collect()
    }
}
