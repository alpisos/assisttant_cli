#!/usr/bin/env node
// A stand-in for `claude -p` in stream-json mode, driven by a script file, for the tests.
// FAKE_CLAUDE_SCRIPT: JSON file, a list of turns; each turn is a list of steps:
//   { text } | { slow, delay } | { tool, input, id } | { builtin, input, result } | { error } | { crash } | { stderr }
// FAKE_CLAUDE_LOG: file that receives one JSON line per event (args, input, mcp result).
// FAKE_CLAUDE_SESSIONS: file listing session ids this "computer" knows.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const log = (entry) => fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify(entry)}\n`);
const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

log({ kind: 'args', args, apiKey: process.env.ANTHROPIC_API_KEY ?? null });

const sessions = process.env.FAKE_CLAUDE_SESSIONS;
const known = fs.existsSync(sessions) ? fs.readFileSync(sessions, 'utf8').split('\n').filter(Boolean) : [];
const resume = flag('--resume');
if (resume && !known.includes(resume)) {
  process.stderr.write(`No conversation found with session ID: ${resume}\n`);
  process.exit(1);
}
const session = resume ?? flag('--session-id') ?? randomUUID();
if (!known.includes(session)) fs.appendFileSync(sessions, `${session}\n`);

const counter = `${process.env.FAKE_CLAUDE_LOG}.turn`;
const nextTurn = () => {
  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
  fs.writeFileSync(counter, String(n + 1));
  return JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_SCRIPT, 'utf8'))[n] ?? [{ text: '(no more script)' }];
};

const mcpUrl = JSON.parse(flag('--mcp-config')).mcpServers.assistttant.url;
let rpcId = 0;
async function rpc(method, params) {
  const res = await fetch(mcpUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  return (await res.json()).result;
}
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
const toolNames = (await rpc('tools/list', {})).tools.map((t) => t.name);

out({ type: 'system', subtype: 'init', session_id: session, tools: toolNames.map((n) => `mcp__assistttant__${n}`) });
out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1900000000, status: 'allowed' }, seven_day: { utilization: 0.1, resetsAt: 1900500000, status: 'allowed' } } } });

let cost = 0;
const usage = { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 20 };
const assistant = (content) => out({ type: 'assistant', message: { id: `msg_${randomUUID()}`, role: 'assistant', content, usage }, parent_tool_use_id: null, session_id: session });
const toolResult = (id, content, isError) => out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError && { is_error: true }) }] }, parent_tool_use_id: null, session_id: session });

async function runTurn(steps) {
  for (const step of steps) {
    if (step.text !== undefined || step.slow) {
      const text = step.text ?? step.slow;
      out({ type: 'stream_event', event: { type: 'message_start', message: { usage } } });
      out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
      for (const piece of step.slow ? text.match(/\S+\s*/g) : [text]) {
        out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } } });
        if (step.delay) await sleep(step.delay);
      }
      assistant([{ type: 'text', text }]);
    } else if (step.tool) {
      const id = step.id ?? `toolu_${randomUUID()}`;
      const name = `mcp__assistttant__${step.tool}`;
      out({ type: 'stream_event', event: { type: 'message_start', message: { usage } } });
      out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } } });
      assistant([{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id, name, input: step.input }]);
      const result = await rpc('tools/call', { name: step.tool, arguments: step.input });
      log({ kind: 'mcp', id, name: step.tool, result });
      // Like the real one, hand pictures on in the Claude API format.
      toolResult(id, result.content.map((c) => (c.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } } : c)), result.isError);
    } else if (step.builtin) {
      const id = `toolu_${randomUUID()}`;
      assistant([{ type: 'tool_use', id, name: step.builtin, input: step.input }]);
      toolResult(id, step.result ?? 'Results');
    } else if (step.error) {
      out({ type: 'result', subtype: 'success', is_error: true, result: step.error, session_id: session, total_cost_usd: cost });
      return false;
    } else if (step.crash) {
      process.stderr.write(`${step.crash}\n`);
      process.exit(3);
    }
  }
  cost += 0.01;
  out({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'done', session_id: session, total_cost_usd: cost, usage });
  return true;
}

// Read user messages from stdin, one JSON object per line; run one scripted turn for each.
let buffer = '';
let queue = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (data) => {
  buffer += data;
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    log({ kind: 'input', message });
    queue = queue.then(() => runTurn(nextTurn()));
  }
});
process.stdin.on('end', async () => { await queue; process.exit(0); });
