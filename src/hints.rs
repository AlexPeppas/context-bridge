//! Finds text in a hook event that is worth comparing with findings. The text stays in memory: never store or log it.
use std::{collections::HashSet, sync::LazyLock};

use regex::Regex;
use serde_json::Value;

const MAX_TEXT: usize = 2000;

/// The prompt, web search or failed command in a Claude Code or Copilot hook event, or "" for everything else.
pub fn research_text(input: &Value) -> String {
    static SEARCH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)web_?search$").unwrap());
    // Copilot reports a failed command as a success whose text ends with the exit code.
    static EXIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<shellId: \S+ completed with exit code (-?\d+)>\s*$").unwrap());
    if let Some(prompt) = input["prompt"].as_str() {
        return ends(prompt);
    }
    if input["is_interrupt"] == true {
        return String::new();
    }
    if let Some(error) = input["error"].as_str().or(input["error"]["message"].as_str()) {
        return ends(error);
    }
    if SEARCH.is_match(input["tool_name"].as_str().or(input["toolName"].as_str()).unwrap_or_default()) {
        let args = if input["tool_input"].is_null() { &input["toolArgs"] } else { &input["tool_input"] };
        // Copilot may send the arguments as JSON text.
        let parsed = args.as_str().and_then(|a| serde_json::from_str::<Value>(a).ok());
        return ends(parsed.as_ref().unwrap_or(args)["query"].as_str().unwrap_or_default());
    }
    let result = input["toolResult"]["textResultForLlm"].as_str().unwrap_or_default();
    match EXIT.captures(result) {
        Some(c) if &c[1] != "0" => ends(&result[..c.get(0).unwrap().start()]),
        _ => String::new(),
    }
}

/// Long text says what it is about near its start or its end.
fn ends(text: &str) -> String {
    let count = text.chars().count();
    if count <= 2 * MAX_TEXT {
        return text.into();
    }
    text.chars().take(MAX_TEXT).chain([' ']).chain(text.chars().skip(count - MAX_TEXT)).collect()
}

/// Words too common in prompts and errors to say what the work is about.
static COMMON: LazyLock<HashSet<&str>> = LazyLock::new(|| {
    "a about add after all also an and any are as at be because been before but by can cannot change changed changes check code \
     command could did do does doesn don done error errors exit fail failed failing fails file files find fix for found from get \
     had has have help how if in into is isn it its just keep keeps last let line look make me more must my need needs new no not \
     of on one only open or our out over per please run running runs see set should show so some still tell test tests than that \
     the their them then there these they this to too try two unless up us use used user users uses using want was way we went \
     were what when where which who why will with without work works would write you your"
        .split_whitespace()
        .collect()
});

/// Distinct words that may say what the text is about, in order.
pub fn keywords(text: &str) -> Vec<String> {
    static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}_]+").unwrap());
    let lower = text.to_lowercase();
    let mut seen = HashSet::new();
    WORD.find_iter(&lower)
        .map(|w| w.as_str())
        .filter(|w| (2..60).contains(&w.chars().count()) && !COMMON.contains(w) && seen.insert(*w))
        .take(150)
        .map(String::from)
        .collect()
}
