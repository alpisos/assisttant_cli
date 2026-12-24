import http from 'node:http';

const list = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : c);

/** The history rules the real API enforces with a 400. Returns a message or ''. */
export function historyProblem(messages) {
  if (messages[0]?.role !== 'user') return 'first message must be user';
  // The API merges neighbouring messages from the same role into one turn.
  const turns = [];
  for (const m of messages) {
    const c = list(m.content);
    if (!c.length) return 'empty content';
    if (c.some((b) => b.type === 'text' && !b.text.trim())) return 'blank text block';
    if (turns.at(-1)?.role === m.role) turns.at(-1).content.push(...c);
    else turns.push({ role: m.role, content: [...c] });
  }
  for (const [i, t] of turns.entries()) {
    if (t.role !== 'assistant') continue;
    const calls = t.content.filter((b) => b.type === 'tool_use').map((b) => b.id);
    const done = new Set(t.content.map((b) => b.tool_use_id));
    const open = t.content.some((b) => b.type === 'server_tool_use' && !done.has(b.id));
    const next = turns[i + 1];
    if (!next) { if (calls.length || !open) return 'conversation must end with a user turn'; continue; }
    const results = next.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
    for (const id of calls) if (!results.includes(id)) return `tool_use ${id} has no tool_result`;
    for (const id of results) if (!calls.includes(id)) return `tool_result ${id} has no tool_use`;
    if (open && next.content.some((b) => b.type !== 'tool_result')) return 'only tool_result blocks may follow an open server tool';
    const firstOther = next.content.findIndex((b) => b.type !== 'tool_result');
    if (firstOther >= 0 && next.content.slice(firstOther).some((b) => b.type === 'tool_result')) return 'tool_result must come first';
  }
  return '';
}

/**
 * Scripted stand-in for the Messages API. Each script entry is
 * { content, stop_reason, delay?, container? }, { status, error } or a function of the request body.
 */
export async function mockClaude(script) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); res.end('{"data":[],"has_more":false}'); return; }
    const body = JSON.parse(raw);
    requests.push({ body, headers: req.headers });
    const fail = (status, message) => { res.writeHead(status, { 'content-type': 'application/json', 'x-should-retry': 'false' }); res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } })); };
    const problem = historyProblem(body.messages);
    if (problem) return fail(400, problem);
    let step = script.shift();
    if (typeof step === 'function') step = await step(body);
    if (!step) return fail(500, 'script is empty');
    if (step.error) return fail(step.status, step.error);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const pause = () => new Promise((ok) => setTimeout(ok, step.delay ?? 0));
    send('message_start', { message: { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, ...(step.container && { container: step.container }) } });
    for (const [index, block] of step.content.entries()) {
      if (block.type === 'text') {
        send('content_block_start', { index, content_block: { type: 'text', text: '' } });
        for (const part of block.text.match(/[\s\S]{1,24}/g) ?? []) { send('content_block_delta', { index, delta: { type: 'text_delta', text: part } }); await pause(); }
      } else if (block.type === 'thinking') {
        send('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
        send('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: block.thinking } });
        send('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'sig' } });
      } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
        send('content_block_start', { index, content_block: { ...block, input: {} } });
        const json = block.rawInput ?? JSON.stringify(block.input);
        for (const part of json.match(/[\s\S]{1,60}/g) ?? []) send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: part } });
        await pause();
      } else send('content_block_start', { index, content_block: block });
      send('content_block_stop', { index });
    }
    send('message_delta', { delta: { stop_reason: step.stop_reason, stop_sequence: null }, usage: { output_tokens: 100 } });
    send('message_stop', {});
    res.end();
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', () => ok()));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, script, close: () => { server.closeAllConnections(); server.close(); } };
}
