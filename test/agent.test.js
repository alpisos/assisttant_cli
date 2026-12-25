import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Agent, claudeArgs, claudeEnv, normalize, repairHistory, SYSTEM, toolName, transcript } from '../src/main/agent.js';
import { ChatStore, Reminders } from '../src/main/chats.js';
import { Library } from '../src/main/library.js';
import { McpBridge } from '../src/main/mcp.js';
import { isPrivateHost, runShell, Toolbox, TOOLS, validate } from '../src/main/tools.js';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');

/** script: a list of turns, each a list of fake-claude steps. */
async function setup(t, script, { permissions = 'ask', onEvent = () => {}, device = 'pc' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assisttant-cli-agent-'));
  const library = new Library(path.join(dir, 'lib'), path.join(dir, 'history'));
  const files = { script: path.join(dir, 'script.json'), log: path.join(dir, 'log.jsonl'), sessions: path.join(dir, 'sessions.txt') };
  fs.writeFileSync(files.script, JSON.stringify(script));
  Object.assign(process.env, { FAKE_CLAUDE_SCRIPT: files.script, FAKE_CLAUDE_LOG: files.log, FAKE_CLAUDE_SESSIONS: files.sessions });
  const bridge = new McpBridge(TOOLS);
  await bridge.start();
  t.after(() => { bridge.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const chats = new ChatStore(library);
  const events = [];
  const trashed = [];
  const toolbox = new Toolbox({
    library: () => library, reminders: new Reminders(library), libraryChanged() {}, openFile() {}, google: {}, browser: {},
    shrinkImage: (b) => ({ data: b, mediaType: 'image/png' }),
    trash: async (abs) => { trashed.push(abs); fs.rmSync(abs, { recursive: true }); },
  });
  const settings = { model: 'claude-opus-5-6', effort: 'medium', permissions, deviceName: device, claudePath: '' };
  const agent = new Agent({
    chats: () => chats, settings: () => settings, toolbox, bridge,
    claude: () => [process.execPath, FAKE], cwd: () => library.root,
    context: async () => 'Time: now', saved() {},
    emit: (e) => { events.push(e); onEvent(e, agent, id); },
  });
  const chat = chats.create(device);
  const id = chat.id;
  await chats.save(chat);
  const entries = () => (fs.existsSync(files.log) ? fs.readFileSync(files.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    agent, chats, id, events, library, trashed, settings, files,
    load: () => chats.load(id),
    log: entries,
    runs: () => entries().filter((e) => e.kind === 'args').map((e) => e.args),
    inputs: () => entries().filter((e) => e.kind === 'input').map((e) => e.message.message.content),
    mcp: () => entries().filter((e) => e.kind === 'mcp'),
    errors: () => events.filter((e) => e.type === 'error').map((e) => e.message),
  };
}

const text = (content) => content.map((c) => c.text ?? '').join('\n');

test('writes a file, then answers; runs Claude Code on the plan, with the app tools', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'must-not-be-used';
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; });
  const s = await setup(t, [[{ tool: 'write_file', input: { path: 'Notes/hi.md', content: 'hello' }, id: 'a' }, { text: 'Done.' }]]);
  await s.agent.send(s.id, { text: 'make a note' });
  assert.deepEqual(s.errors(), []);
  assert.equal(fs.readFileSync(path.join(s.library.root, 'Notes/hi.md'), 'utf8'), 'hello');
  const [args] = s.runs();
  assert.equal(s.log()[0].apiKey, null, 'no API key reaches Claude Code');
  assert.equal(args[args.indexOf('--system-prompt') + 1], SYSTEM);
  assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-6');
  assert.equal(args[args.indexOf('--tools') + 1], 'WebSearch,WebFetch,Read');
  assert.ok(args.includes('--strict-mcp-config'));
  const chat = await s.load();
  assert.equal(chat.undo.a.path, 'Notes/hi.md');
  assert.equal(chat.title, 'make a note');
  assert.equal(chat.usage.limits.five_hour.used, 0.25);
  assert.ok(chat.usage.cost > 0);
  const names = chat.messages.flatMap((m) => m.content).filter((b) => b.type === 'tool_use').map((b) => b.name);
  assert.deepEqual(names, ['write_file'], 'tool names are shown without the MCP prefix');
  assert.equal(chat.messages.at(-1).content[0].text, 'Done.');
  assert.match(text(s.inputs()[0]), /<app_context>/);
});

test('the next message resumes the same Claude Code session', async (t) => {
  const s = await setup(t, [[{ text: 'one' }], [{ text: 'two' }]]);
  await s.agent.send(s.id, { text: 'first' });
  await s.agent.send(s.id, { text: 'second' });
  const [a, b] = s.runs();
  const session = a[a.indexOf('--session-id') + 1];
  assert.equal(b[b.indexOf('--resume') + 1], session);
  assert.doesNotMatch(text(s.inputs()[1]), /earlier_conversation/);
});

test('a lost session (another computer) starts a new one with the story so far', async (t) => {
  const s = await setup(t, [[{ text: 'one' }], [{ text: 'two' }]]);
  await s.agent.send(s.id, { text: 'first' });
  fs.writeFileSync(s.files.sessions, ''); // Claude Code forgot it
  await s.agent.send(s.id, { text: 'second' });
  assert.deepEqual(s.errors(), []);
  const runs = s.runs();
  assert.equal(runs.length, 3);
  assert.ok(runs[1].includes('--resume'));
  assert.ok(runs[2].includes('--session-id'));
  const sent = text(s.inputs().at(-1));
  assert.match(sent, /earlier_conversation[\s\S]*User: first[\s\S]*Assistant: one/);
  assert.equal((await s.load()).messages.at(-1).content[0].text, 'two');
});

test('a message sent mid-task reaches Claude with the next tool result', async (t) => {
  const s = await setup(t, [[{ tool: 'write_file', input: { path: 'x.md', content: '1' } }, { text: 'ok' }]], {
    onEvent: (e, agent, id) => { if (e.type === 'tool-run') agent.send(id, { text: 'use French' }); },
  });
  await s.agent.send(s.id, { text: 'go' });
  const [call] = s.mcp();
  assert.match(text(call.result.content), /<message_from_user>\nuse French/);
  const chat = await s.load();
  const shown = chat.messages.find((m) => m.role === 'user' && m.content.some((b) => b.type === 'tool_result'));
  assert.equal(shown.content.at(-1).text, 'use French', 'the chat shows the message where it arrived');
});

test('a message sent after the last tool starts another turn in the same process', async (t) => {
  const s = await setup(t, [[{ slow: 'thinking about it now', delay: 40 }], [{ text: 'Shorter.' }]], {
    onEvent: (e, agent, id) => { if (e.type === 'text' && !s.queued) { s.queued = true; agent.send(id, { text: 'shorter' }); } },
  });
  await s.agent.send(s.id, { text: 'go' });
  assert.equal(s.runs().length, 1);
  assert.equal(s.inputs()[1][0].text, 'shorter');
  assert.equal((await s.load()).messages.at(-1).content[0].text, 'Shorter.');
});

test('questions wait for the answer typed in chat', async (t) => {
  const s = await setup(t, [[{ tool: 'ask_user', input: { question: 'Which colour?', options: ['Red'] } }, { text: 'ok' }]], {
    onEvent: (e, agent, id) => { if (e.type === 'prompt' && e.prompt) agent.send(id, { text: 'Blue' }); },
  });
  await s.agent.send(s.id, { text: 'go' });
  assert.match(text(s.mcp()[0].result.content), /The user answered: Blue/);
  const chat = await s.load();
  const result = chat.messages.flatMap((m) => m.content).find((b) => b.type === 'tool_result');
  assert.equal(result.content, 'The user answered: Blue', 'stored as text so the chat shows the answer');
});

test('approvals: decline with a reason, allow once, allow for the task', async (t) => {
  const replies = [{ text: 'no, list them instead' }, { decision: 'always' }];
  let prompts = 0;
  const s = await setup(t, [[
    { tool: 'run_command', input: { command: 'echo one', purpose: 'x' } },
    { tool: 'run_command', input: { command: 'echo two', purpose: 'x' } },
    { tool: 'run_command', input: { command: 'echo two', purpose: 'x' } },
    { text: 'ok' },
  ]], { onEvent: (e, agent, id) => { if (e.type === 'prompt' && e.prompt) { prompts++; agent.answer(id, e.prompt.id, replies.shift()); } } });
  await s.agent.send(s.id, { text: 'go' });
  const [a, b, c] = s.mcp().map((m) => m.result);
  assert.equal(a.isError, true);
  assert.match(text(a.content), /list them instead/);
  assert.match(text(b.content), /two[\s\S]*Exit code 0/);
  assert.match(text(c.content), /two/);
  assert.equal(prompts, 2);
});

test('stopping mid-command ends Claude Code and leaves a chat that can continue', async (t) => {
  const s = await setup(t, [
    [{ tool: 'run_command', input: { command: process.platform === 'win32' ? 'Start-Sleep 30' : 'sleep 30', purpose: 'wait' } }, { text: 'never' }],
    [{ text: 'Hello again.' }],
  ], { permissions: 'trust', onEvent: (e, agent, id) => { if (e.type === 'tool-run') setTimeout(() => agent.stop(id), 300); } });
  const began = Date.now();
  await s.agent.send(s.id, { text: 'go' });
  assert.ok(Date.now() - began < 15_000);
  assert.equal(s.events.at(-1).stopped, true);
  assert.deepEqual(s.errors(), []);
  await s.agent.send(s.id, { text: 'still there?' });
  assert.deepEqual(s.errors(), []);
  const chat = await s.load();
  assert.equal(chat.messages.at(-1).content[0].text, 'Hello again.');
  assert.ok(chat.messages.some((m) => m.content.some?.((b) => b.content === 'Not run: the task was interrupted.')), 'the stopped call shows as not run');
});

test('stopping while text streams keeps the partial reply', async (t) => {
  const s = await setup(t, [[{ slow: 'word '.repeat(200), delay: 20 }], [{ text: 'ok' }]], {
    onEvent: (e, agent, id) => { if (e.type === 'text' && !s.stopping) { s.stopping = true; setTimeout(() => agent.stop(id), 60); } },
  });
  await s.agent.send(s.id, { text: 'talk' });
  const chat = await s.load();
  assert.match(chat.messages.at(-1).content[0].text, /^word/);
  await s.agent.send(s.id, { text: 'next' });
  assert.equal((await s.load()).messages.at(-1).content[0].text, 'ok');
});

test('bad tool input is returned to Claude, not run', async (t) => {
  const s = await setup(t, [[{ tool: 'write_file', input: { path: 'x.md' } }, { text: 'ok' }]]);
  await s.agent.send(s.id, { text: 'go' });
  assert.match(text(s.mcp()[0].result.content), /content is missing/);
  assert.equal(fs.existsSync(path.join(s.library.root, 'x.md')), false);
});

test('errors are explained and can be retried', async (t) => {
  const s = await setup(t, [[{ error: "You've hit your limit · resets 3am" }], [{ text: 'ok' }]]);
  await s.agent.send(s.id, { text: 'go' });
  assert.match(s.errors()[0], /usage limit is reached/);
  await s.agent.retry(s.id);
  assert.equal((await s.load()).messages.at(-1).content[0].text, 'ok');
});

test('a sign-in problem points to Claude Code, and a crash reports its message', async (t) => {
  const s = await setup(t, [[{ error: 'Not logged in · Please run /login' }], [{ crash: 'Something broke badly' }]]);
  await s.agent.send(s.id, { text: 'go' });
  assert.match(s.errors()[0], /not signed in/);
  assert.equal(s.events.find((e) => e.type === 'error').settings, true);
  await s.agent.send(s.id, { text: 'again' });
  assert.match(s.errors()[1], /Something broke badly/);
});

test('built-in web tools show under the names the interface knows', async (t) => {
  const s = await setup(t, [[{ builtin: 'WebSearch', input: { query: 'weather' }, result: 'Sunny' }, { text: 'Sunny.' }]]);
  await s.agent.send(s.id, { text: 'weather?' });
  const blocks = (await s.load()).messages.flatMap((m) => m.content);
  assert.equal(blocks.find((b) => b.type === 'tool_use').name, 'web_search');
  assert.equal(blocks.find((b) => b.type === 'tool_result').content, 'Sunny');
  assert.ok(s.events.some((e) => e.type === 'tool-result' && e.result.content === 'Sunny'));
});

test('files: outside paths need approval, internal data is off limits', async (t) => {
  const outside = path.join(os.tmpdir(), 'assistttant-outside.txt');
  const asked = [];
  const s = await setup(t, [[
    { tool: 'write_file', input: { path: '../../escape.txt', content: 'x' } }, { tool: 'read_file', input: { path: outside } },
    { tool: 'write_file', input: { path: '.assistttant/chats/x.json', content: 'x' } }, { tool: 'delete_file', input: { path: '' } },
    { text: 'ok' },
  ]], { onEvent: (e, agent, id) => { if (e.type === 'prompt' && e.prompt) { asked.push(e.prompt.title); agent.answer(id, e.prompt.id, { decision: 'deny' }); } } });
  await s.agent.send(s.id, { text: 'go' });
  assert.ok(s.mcp().every((m) => m.result.isError));
  assert.deepEqual(asked, ['Write outside the library', 'Read outside the library']);
});

test('edit_file keeps Windows line endings and refuses ambiguous edits', async (t) => {
  const s = await setup(t, []);
  const file = path.join(s.library.root, 'a.txt');
  fs.writeFileSync(file, 'one\r\ntwo\r\ntwo\r\n');
  const box = s.agent.deps.toolbox;
  const ctx = { approve() {} };
  await assert.rejects(box.run('edit_file', { path: 'a.txt', old_text: 'two', new_text: '3' }, ctx), /2 times/);
  await box.run('edit_file', { path: 'a.txt', old_text: 'one\ntwo', new_text: '$& x\ny' }, ctx);
  assert.equal(fs.readFileSync(file, 'utf8'), '$& x\r\ny\r\ntwo\r\n');
  await box.run('remember', { fact: 'Likes tea' }, ctx);
  await box.run('remember', { fact: 'Has a cat' }, ctx);
  assert.match(fs.readFileSync(path.join(s.library.root, 'Memory.md'), 'utf8'), /\n\n- Likes tea\n- Has a cat\n$/);
});

test('helpers: names, stored shape, history repair, transcript, arguments, environment', () => {
  assert.equal(toolName('mcp__assistttant__list_files'), 'list_files');
  assert.equal(toolName('WebFetch'), 'web_fetch');
  assert.deepEqual(normalize([{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: '/a.pdf' } }]),
    [{ type: 'tool_use', id: 'r', name: 'read_file', input: { path: '/a.pdf' } }]);
  const messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'x', input: {} }] }];
  repairHistory(messages);
  assert.equal(messages.at(-1).content[0].tool_use_id, 'a');
  assert.match(transcript([{ role: 'user', content: [{ type: 'text', text: '<app_context>x</app_context>' }, { type: 'text', text: 'hello' }] }]), /^User: hello$/);
  const args = claudeArgs({ model: 'claude-haiku-5-5', effort: 'low', sessionId: 'abc', resume: true, mcpConfig: '{}' });
  assert.equal(args[args.indexOf('--resume') + 1], 'abc');
  assert.ok(args.includes('Read(~/.claude/projects/*/abc/tool-results/**)'), 'Read is limited to this session\'s saved results');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  const env = claudeEnv({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', PATH: '/usr/bin', HOME: '/h' });
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.HOME, '/h');
});

test('schemas and network checks', async () => {
  for (const t of TOOLS) assert.equal(typeof Toolbox.prototype[t.name], 'function', t.name);
  assert.match(validate('update_plan', { steps: [{ text: 'a', status: 'later' }] }), /one of/);
  assert.equal(await isPrivateHost('192.168.1.1'), true);
  assert.equal(await isPrivateHost('[::ffff:127.0.0.1]'), true);
  assert.equal(await isPrivateHost('8.8.8.8'), false);
});

test('the MCP server only answers its own secret address', async (t) => {
  const bridge = new McpBridge(TOOLS);
  await bridge.start();
  t.after(() => bridge.close());
  const session = bridge.open(async () => ({ content: [{ type: 'text', text: 'hi' }] }));
  const url = JSON.parse(session.config).mcpServers.assistttant.url;
  const post = (to, body) => fetch(to, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post(url.replace(/[0-9a-f]{48}$/, '0'.repeat(48)), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 404);
  const list = await (await post(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
  assert.equal(list.result.tools.length, TOOLS.length);
  assert.equal((await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  session.close();
  assert.equal((await post(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).status, 404);
});

test('commands time out and do not see API keys', async () => {
  process.env.ANTHROPIC_API_KEY = 'secret-value';
  const win = process.platform === 'win32';
  const r = await runShell(win ? 'echo "key=$env:ANTHROPIC_API_KEY."; echo "ünï"' : 'echo "key=$ANTHROPIC_API_KEY."; echo "ünï"', { cwd: os.tmpdir() });
  delete process.env.ANTHROPIC_API_KEY;
  assert.match(r.output, /key=\./);
  assert.match(r.output, /ünï/);
  assert.equal((await runShell(win ? 'Start-Sleep 20' : 'sleep 20', { cwd: os.tmpdir(), timeout: 700 })).timedOut, true);
});

test('Claude Code keeps the whole PATH, whatever its letter case', () => {
  for (const key of ['Path', 'PATH']) {
    const env = claudeEnv({ [key]: 'one' });
    assert.deepEqual(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH'), [key]);
    assert.ok(env[key].endsWith(`${path.delimiter}one`));
  }
});
