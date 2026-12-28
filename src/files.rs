//! Read-only access to the folders the person shared. Nothing here writes to a shared file.
use std::{fs, path::{Component, Path, PathBuf}, sync::LazyLock};

use anyhow::{Result, anyhow, ensure};
use regex::RegexSet;

use crate::config::Config;

const MAX_TEXT: usize = 100_000;
const MAX_READ: u64 = 20_000_000;
const MAX_LISTED: usize = 500;

/// Names refused even inside a shared folder.
static SECRET: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"(?i)^\.env(\..*)?$",
        r"(?i)^\.(ssh|git|aws|azure|gnupg|context-bridge)$",
        r"(?i)^id_(rsa|dsa|ecdsa|ed25519)",
        r"(?i)\.(pem|key|pfx|p12|kdbx|ppk)$",
        r"(?i)^\.(npmrc|netrc|git-credentials)$",
        r"(?i)^credentials(\.json)?$",
    ])
    .unwrap()
});

pub fn is_secret(name: &str) -> bool {
    SECRET.is_match(name)
}

/// Path parts that could reach something other than the name they show.
fn is_unsafe_part(part: &str, windows: bool) -> bool {
    part == ".."
        || part.contains('\0')
        // Windows: ":" reaches alternate data streams or drives, and trailing dots and spaces are dropped on open.
        || (windows && (part.contains(':') || part.ends_with(['.', ' '])))
}

pub struct Shared {
    pub real: PathBuf,
    /// Canonical "share/sub/file", so notes made through different spellings land on one file.
    pub name: String,
    pub meta: fs::Metadata,
}

/// Resolves "share/sub/file" for a machine. The same error covers "missing" and "not allowed".
pub fn resolve(config: &Config, machine: &str, wanted: &str) -> Result<Shared> {
    find(config, machine, wanted)
        .ok_or_else(|| anyhow!("\"{wanted}\" does not exist or is not shared with {machine}. Use list_files to see what is."))
}

fn find(config: &Config, machine: &str, wanted: &str) -> Option<Shared> {
    let mut parts = wanted.split(['/', '\\']).filter(|p| !p.is_empty());
    let share_name = parts.next()?;
    let share = config.shares.get(share_name)?;
    if machine != config.main && !share.machines.iter().any(|m| m == machine) {
        return None;
    }
    let rest: Vec<&str> = parts.collect();
    if rest.iter().any(|p| is_unsafe_part(p, cfg!(windows)) || is_secret(p)) {
        return None;
    }
    // Canonical paths follow links and expand Windows short names such as SERVER~1.PEM, so what is
    // checked here is the file that would really be opened.
    let root = fs::canonicalize(&share.path).ok()?;
    let real = fs::canonicalize(rest.iter().fold(root.clone(), |path, part| path.join(part))).ok()?;
    let inside = real.strip_prefix(&root).ok()?;
    let mut name = share_name.to_owned();
    for part in inside.components() {
        let Component::Normal(part) = part else { return None };
        let part = part.to_str()?;
        if is_secret(part) {
            return None;
        }
        name = format!("{name}/{part}");
    }
    if real.file_name().and_then(|n| n.to_str()).is_some_and(is_secret) {
        return None;
    }
    let meta = fs::metadata(&real).ok()?;
    Some(Shared { real, name, meta })
}

/// One line per entry: folders end in "/", files show their size.
pub fn list(config: &Config, machine: &str, wanted: Option<&str>) -> Result<Vec<String>> {
    let line = |f: &Shared| if f.meta.is_dir() { format!("{}/", f.name) } else { format!("{}  ({} bytes)", f.name, f.meta.len()) };
    let Some(wanted) = wanted.filter(|w| !w.is_empty()) else {
        let mine = |s: &&crate::config::Share| machine == config.main || s.machines.iter().any(|m| m == machine);
        return Ok(config.shares.iter().filter(|(_, s)| mine(s)).map(|(name, _)| format!("{name}/")).collect());
    };
    let dir = resolve(config, machine, wanted)?;
    if !dir.meta.is_dir() {
        return Ok(vec![line(&dir)]);
    }
    let mut names: Vec<_> = fs::read_dir(&dir.real)?.flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
    names.sort();
    // Leaves out secrets, broken links and links that lead out of the share.
    Ok(names.iter().filter_map(|n| find(config, machine, &format!("{}/{n}", dir.name))).take(MAX_LISTED).map(|f| line(&f)).collect())
}

pub enum Content {
    /// A file a model cannot read as text.
    Binary,
    Text { text: String, total_lines: usize, next_offset: Option<usize> },
}

/// Reads text by line range, starting at line `offset` (from 1).
pub fn read(path: &Path, meta: &fs::Metadata, name: &str, offset: usize, limit: usize) -> Result<Content> {
    ensure!(meta.is_file(), "\"{name}\" is a folder. Use list_files.");
    if meta.len() > MAX_READ {
        return Ok(Content::Binary);
    }
    let bytes = fs::read(path)?;
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return Ok(Content::Binary);
    }
    let all = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = all.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let start = (offset - 1).min(lines.len());
    let (mut end, mut size) = (start, 0);
    while end < lines.len() && end < start + limit {
        size += lines[end].len() + 1;
        if size > MAX_TEXT && end > start {
            break;
        }
        end += 1;
    }
    // A single line can still be longer than the limit.
    let mut text = lines[start..end].join("\n");
    text.truncate(text.floor_char_boundary(MAX_TEXT));
    Ok(Content::Text { text, total_lines: lines.len(), next_offset: (end < lines.len()).then_some(end + 1) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_spellings_that_open_another_file_are_refused() {
        for p in [".env.", ".env ", "server.pem.", "server.pem. .", "plan.md:stream", "..", "."] {
            assert!(is_unsafe_part(p, true), "{p}");
        }
        for p in ["plan.md", ".gitignore", "my notes", "v1.2"] {
            assert!(!is_unsafe_part(p, true), "{p}");
        }
    }
}
