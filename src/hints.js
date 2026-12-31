// Finds text in a hook event that is worth comparing with findings. The text stays in memory: never store or log it.
const MAX_TEXT = 2000;

/** The prompt, web search or failed command in a Claude Code or Copilot hook event, or '' for everything else. */
export function researchText(input) {
  const ends = (s) => (s.length > 2 * MAX_TEXT ? `${s.slice(0, MAX_TEXT)} ${s.slice(-MAX_TEXT)}` : s);
  if (typeof input.prompt === 'string') return ends(input.prompt);
  if (input.is_interrupt) return '';
  const error = input.error?.message ?? input.error;
  if (typeof error === 'string') return ends(error);
  if (/web_?search$/i.test(input.tool_name ?? input.toolName ?? '')) {
    let args = input.tool_input ?? input.toolArgs;
    if (typeof args === 'string') try { args = JSON.parse(args); } catch { return ''; }
    return typeof args?.query === 'string' ? ends(args.query) : '';
  }
  // Copilot reports a failed command as a success whose text ends with the exit code.
  const result = input.toolResult?.textResultForLlm;
  const failed = typeof result === 'string' && /<shellId: \S+ completed with exit code (?!0>)-?\d+>\s*$/.exec(result.slice(-200));
  return failed ? ends(result.slice(0, result.lastIndexOf('<shellId:'))) : '';
}

// Words too common in prompts and errors to say what the work is about.
const COMMON = new Set(`a about add after all also an and any are as at be because been before but by can cannot change changed changes check
code command could did do does doesn don done error errors exit fail failed failing fails file files find fix for found from get had has have
help how if in into is isn it its just keep keeps last let line look make me more must my need needs new no not of on one only open or our out
over per please run running runs see set should show so some still tell test tests than that the their them then there these they this to too try
two unless up us use used user users uses using want was way we went were what when where which who why will with without work works would write
you your`.split(/\s+/));

/** Distinct words that may say what the text is about, in order. */
export function keywords(text) {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((w) => w.length > 1 && w.length < 60 && !COMMON.has(w));
  return [...new Set(words)].slice(0, 150);
}
