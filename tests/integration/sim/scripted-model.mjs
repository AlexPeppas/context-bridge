// Stands in for the model behind the real Claude Code and Copilot CLIs in a dry run.
// It speaks just enough of the Anthropic Messages and OpenAI chat formats to make the CLI call
// the bridge's tools in order. Usage: scripted-model.mjs <claude|copilot> <log file>; prints its port.
import fs from 'node:fs';
import http from 'node:http';
const logFile = process.argv[3];
const code = (t) => /\d{4,5}-\d{4,5}-\d{4,5}/.exec(t)?.[0] ?? 'no code seen';

/** The next tool call for a prompt, given the results so far, or null when finished. */
function next(prompt, results) {
  const send = /read the file (\S+) and publish one finding to (.+?) titled (itest \S+ agent-finding \S+) .* titled (itest \S+ agent-handover \S+), with the text: (.+?) Do both steps/.exec(prompt);
  if (send) {
    const [, codeFile, targets, title, handover, text] = send, to = targets.split(' and ');
    return [
      () => ['read_file', { path: codeFile }],
      () => ['publish_finding', { title, to, body: `The release code is ${code(results[0])}.` }],
      () => ['hand_over', { title: handover, to, note: 'See note.md', texts: [{ name: 'note.md', text }] }],
    ][results.length]?.() ?? null;
  }
  const senders = /each of these machines: (.+?)\. Their/.exec(prompt)[1].split(', ');
  const inbox = (results[0] ?? '').split('\n\n---\n\n');
  const from = (kind, name) => inbox.find((i) => i.split('\n')[0].endsWith(`${kind} ${name}`));
  return [
    () => ['check_inbox', {}],
    ...senders.flatMap((name, i) => [
      () => ['read_file', { path: /document:\d+/.exec(from('agent-handover', name))?.[0] ?? 'missing' }],
      () => ['send_message', { to: name, text: `Codes: ${code(from('agent-finding', name))} and ${code(results[1 + 2 * i])}` }],
    ]),
  ][results.length]?.() ?? null;
}
const textOf = (c) => (typeof c === 'string' ? c : (c ?? []).map((p) => p.text ?? '').join('\n'));

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : {};
  const anthropic = req.url.includes('/messages');
  if (!body.messages || req.url.includes('count_tokens')) return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"input_tokens":1,"data":[]}');
  const users = body.messages.filter((m) => m.role === 'user').map((m) => textOf(m.content));
  const prompt = users.find((t) => t.includes('This is an integration test')) ?? '';
  // Claude lists MCP tools by name only, until the model loads them with ToolSearch.
  const parts = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  const searches = new Set(parts.filter((p) => p.type === 'tool_use' && p.name === 'ToolSearch').map((p) => p.id));
  const results = anthropic
    ? parts.filter((p) => p.type === 'tool_result' && !searches.has(p.tool_use_id)).map((p) => textOf(p.content))
    : body.messages.filter((m) => m.role === 'tool').map((m) => textOf(m.content));
  const tools = (body.tools ?? []).map((t) => t.name ?? t.function?.name);
  let step = prompt && tools.length ? next(prompt, results) : null;
  let tool = step && tools.find((t) => t?.endsWith(step[0]));
  if (step && !tool && tools.includes('ToolSearch') && searches.size < 5) {
    step = ['ToolSearch', { query: `select:mcp__context-bridge__${step[0]}`, max_results: 5 }];
    tool = 'ToolSearch';
  }
  fs.appendFileSync(logFile, `${req.url} results=${results.length} tools=${tools.length} bridge=${tools.filter((t) => /context.bridge/.test(t)).length} next=${step?.[0]} found=${tool}\n${results.at(-1)?.slice(0, 300) ?? ''}\n`);
  const text = step ? `The tool ${step[0]} is not available.` : 'Finished.';
  const agent = /pass agent (\S+) whenever/.exec(prompt)?.[1];
  const args = step && JSON.stringify(tool === 'ToolSearch' ? step[1] : { ...step[1], agent });
  const sse = (events) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const e of events) res.write(`${e.type ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`);
    if (!anthropic) res.write('data: [DONE]\n\n');
    res.end();
  };
  if (anthropic) {
    const block = tool ? { type: 'tool_use', id: `toolu_${results.length}_${searches.size}`, name: tool, input: {} } : { type: 'text', text: '' };
    const message = { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!body.stream) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...message, content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
    return sse([
      { type: 'message_start', message }, { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' },
    ]);
  }
  const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${results.length}`, type: 'function', function: { name: tool, arguments: args } }] } : { role: 'assistant', content: text };
  const base = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model };
  const finish = tool ? 'tool_calls' : 'stop', usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (!body.stream) {
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { content: null, ...delta }, finish_reason: finish }], usage }));
  }
  sse([{ ...base, choices: [{ index: 0, delta, finish_reason: null }] }, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage }]);
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
