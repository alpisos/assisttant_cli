import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Agent, claudeArgs, claudeEnv, normalize, repairHistory, SYSTEM, toolName, transcript } from '../src/main/agent.js';
import { ChatStore, Reminders } from '../src/main/chats.js';
import { ContextItems, describeItem } from '../src/main/context.js';
import { Library } from '../src/main/library.js';
import { McpBridge } from '../src/main/mcp.js';
import { isPrivateHost, runShell, Toolbox, TOOLS, validate } from '../src/main/tools.js';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');

/** script: a list of turns, each a list of fake-claude steps. */
async function setup(t, script, { permissions = 'ask', onEvent = () => {}, device = 'pc' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistttant-cli-agent-'));
  const library = new Library(path.join(dir, 'lib'), path.join(dir, 'history'));
  const files = { script: path.join(dir, 'script.json'), log: path.join(dir, 'log.jsonl'), sessions: path.join(dir, 'sessions.txt') };
  fs.writeFileSync(files.script, JSON.stringify(script));
  Object.assign(process.env, { FAKE_CLAUDE_SCRIPT: files.script, FAKE_CLAUDE_LOG: files.log, FAKE_CLAUDE_SESSIONS: files.sessions });
  const bridge = new McpBridge(TOOLS);
  await bridge.start();
  t.after(() => { bridge.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const chats = new ChatStore(library);
  const context = new ContextItems(library, (chatId) => chats.sessionOf(chatId));
  const events = [];
  const trashed = [];
  const toolbox = new Toolbox({
    library: () => library, chats: () => chats, context: () => context, reminders: new Reminders(library), libraryChanged() {}, openFile() {}, google: {}, browser: {},
    shrinkImage: (b) => ({ data: b, mediaType: 'image/png' }),
    trash: async (abs) => { trashed.push(abs); fs.rmSync(abs, { recursive: true }); },
  });
  const settings = { model: 'claude-opus-5-6', effort: 'medium', permissions, deviceName: device, claudePath: '', autoRefresh: false };
  const agent = new Agent({
    chats: () => chats, settings: () => settings, toolbox, bridge,
    claude: () => [process.execPath, FAKE], cwd: () => library.root,
    context: async () => 'Time: now', saved() {}, refreshAt: 1000, // the fake reports 1060 tokens
    items: (chatId) => context.list(chatId), others: (chatId) => context.others(chatId), family: (chatId) => chats.family(chatId), result: (...args) => context.result(...args), memory: async () => 'Likes tea',
    emit: (e) => { events.push(e); onEvent(e, agent, id); },
  });
  const chat = chats.create(device);
  const id = chat.id;
  await chats.save(chat);
  const entries = () => (fs.existsSync(files.log) ? fs.readFileSync(files.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    agent, chats, context, id, events, library, trashed, settings, files,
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
  assert.equal(env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT, '0', 'an approval can stay open for as long as it takes');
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

test('context items: saved by number, shown to a new conversation, and later only what changed elsewhere', async (t) => {
  const s = await setup(t, [
    [{ tool: 'save_context', input: { title: 'Size', text: 'Waist 89 cm' } }, { tool: 'save_context', input: { title: 'Size', text: 'Waist 86 cm', number: 1 } },
      { tool: 'save_context', input: { title: 'x', text: 'y', number: 9 } }, { text: 'one' }],
    [{ text: 'two' }], [{ text: 'three' }], [{ text: 'four' }],
  ]);
  await s.agent.send(s.id, { text: 'first' });
  assert.match(text(s.inputs()[0]), /<chat_context>\nMemory\.md[^]*Likes tea/);
  assert.match(text(s.mcp()[1].result.content), /Updated #1 Size: Waist 86 cm/);
  assert.match(text(s.mcp()[2].result.content), /no item #9[^]*#1 Size/);
  await s.agent.send(s.id, { text: 'second' });
  assert.doesNotMatch(text(s.inputs()[1]), /chat_context/, 'Claude saved these itself, so nothing is repeated');

  const [item] = await s.context.list(s.id);
  await new Promise((ok) => setTimeout(ok, 5));
  await s.context.save(s.id, { id: item.id, title: 'Size', text: 'Waist 80 cm' }); // the user edits it by hand
  await s.agent.send(s.id, { text: 'third' });
  assert.match(text(s.inputs()[2]), /changed outside[^]*#1 Size: Waist 80 cm/);

  fs.writeFileSync(s.files.sessions, ''); // another computer
  await s.agent.send(s.id, { text: 'fourth' });
  assert.match(text(s.inputs().at(-1)), /Likes tea[^]*#1 Size: Waist 80 cm[^]*earlier_conversation[^]*Assistant: three/);
  assert.doesNotMatch(JSON.stringify((await s.load()).messages), /chat_context/, 'not stored in the chat');
});

test('Auto-refresh: saves items and a note, then continues in a new conversation', async (t) => {
  const s = await setup(t, [
    [{ text: 'Bought the boots.' }],
    [{ tool: 'run_command', input: { command: 'echo no', purpose: 'x' } }, { tool: 'save_context', input: { title: 'Boots', text: 'Bought, size 42' } }, { text: 'HANDOFF: looking for a belt.' }],
    [{ text: 'Here is a belt.' }], [{ text: 'second note' }],
  ], { permissions: 'trust' });
  s.settings.autoRefresh = true;
  await s.agent.send(s.id, { text: 'buy boots' });
  assert.deepEqual(s.errors(), []);
  assert.equal(s.runs().length, 2);
  assert.ok(s.runs()[1].includes('--resume'), 'asked while the conversation is still cached');
  assert.equal(s.mcp()[0].result.isError, true, 'nothing else can happen during a refresh');
  let chat = await s.load();
  assert.equal(chat.session, null);
  assert.equal(chat.messages.length, 3);
  assert.match(chat.messages[2].content, /1 context item and/);
  assert.doesNotMatch(JSON.stringify([chat.messages, s.events.filter((e) => e.type !== 'usage')]), /HANDOFF|app_request/, 'the step itself does not show');

  await s.agent.send(s.id, { text: 'and a belt' });
  assert.ok(s.runs()[2].includes('--session-id'));
  const sent = text(s.inputs()[2]);
  assert.match(sent, /Likes tea[^]*#1 Boots: Bought, size 42[^]*HANDOFF: looking for a belt[^]*User: buy boots[^]*Assistant: Bought the boots/);
  assert.doesNotMatch(sent, /Refreshed\. Claude/);
  chat = await s.load();
  assert.equal(chat.messages.filter((m) => m.role === 'note').length, 2, 'the long chat was refreshed again');
});

test('Auto-refresh: a message sent meanwhile is answered afterwards, and a failure changes nothing', async (t) => {
  const s = await setup(t, [[{ text: 'one' }], [{ slow: 'note note', delay: 30 }], [{ text: 'two' }], [{ error: "You've hit your limit" }], [{ text: 'three' }]], {
    onEvent: (e, agent, id) => { if (e.status === 'Refreshing the chat' && !s.sent) { s.sent = true; agent.send(id, { text: 'one more thing' }); } },
  });
  s.settings.autoRefresh = true;
  await s.agent.send(s.id, { text: 'go' });
  assert.deepEqual(s.errors(), []);
  assert.match(text(s.inputs()[2]), /note note[^]*one more thing/);
  assert.doesNotMatch(text(s.inputs()[1]), /one more thing/);
  let chat = await s.load();
  assert.deepEqual(chat.messages.filter((m) => m.role === 'assistant').map((m) => m.content[0].text), ['one', 'two']);
  assert.deepEqual(s.events.at(-1).unsent, []);
  assert.ok(chat.session.id, 'the second refresh hit the limit, so the conversation stays');
  await s.agent.send(s.id, { text: 'next' });
  assert.ok(s.runs().at(-1).includes('--resume'));
  assert.equal(s.runs().length, 5, 'not tried again until the chat has grown');
  chat = await s.load();
  assert.equal(chat.messages.at(-1).content[0].text, 'three');
});

test('refresh by hand works with Auto-refresh off', async (t) => {
  const s = await setup(t, [[{ text: 'one' }], [{ text: 'note' }]]);
  await s.agent.send(s.id, { text: 'go' });
  assert.equal(s.runs().length, 1);
  await s.agent.refresh(s.id);
  assert.equal((await s.load()).handoff.text, 'note');
  await s.agent.refresh(s.id);
  assert.equal(s.runs().length, 2);
  assert.match(s.events.findLast((e) => e.type === 'notice').message, /already starts fresh/);
});

test('a new branch sees what its parent knows, picks its items, and passes on what matters', async (t) => {
  const s = await setup(t, [
    [{ text: 'You like velvet.' }], [{ text: 'Later talk.' }],
    [{ tool: 'use_context', input: { numbers: [2, 7] } }, { tool: 'use_context', input: { numbers: [2] } }, { tool: 'save_context', input: { title: 'Boots', text: 'Doc Martens, 42' } },
      { tool: 'share_context', input: { number: 3, chats: ['nobody'] } }, { tool: 'share_context', input: { number: 3, chats: ['parent'] } }, { text: 'Found them.' }],
    [{ text: 'three' }], [{ text: 'four' }],
  ]);
  await s.context.save(s.id, { title: 'Taste', text: 'Velvet and lace' });
  await s.context.save(s.id, { title: 'Shoe size', text: '42' });
  await s.agent.send(s.id, { text: 'what do I like' });
  await s.agent.send(s.id, { text: 'tell me more' });
  const { id } = await s.chats.branch(s.id, { title: ' Black\n boots ', message: 1, device: 'pc' });
  await s.agent.send(id, { text: 'find boots' });
  assert.deepEqual(s.errors(), []);
  const first = text(s.inputs()[2]);
  assert.match(first, /"Black boots", is a branch of "what do I like" \(chat id [^)]+\)[^]*Context items of the parent[^]*#1 Taste: Velvet and lace[^]*#2 Shoe size: 42[^]*<parent_conversation>[^]*You like velvet/);
  assert.doesNotMatch(first, /Later talk|With your first message|Context items of this chat/, 'only up to the message it branched from');
  const [wrong, used, , stranger, shared] = s.mcp().map((m) => text(m.result.content));
  assert.match(wrong, /no item #7/);
  assert.match(used, /#2 Shoe size: 42/);
  assert.match(stranger, /Choose from: .*"what do I like"/);
  assert.match(shared, /Gave #3 Boots to "what do I like"/);
  assert.deepEqual((await s.context.list(id)).map((i) => i.n), [2, 3]);
  assert.deepEqual((await s.context.list(s.id)).map((i) => i.n), [1, 2, 3]);
  assert.equal((await s.chats.load(id)).pick, undefined);

  await s.agent.send(id, { text: 'and?' });
  assert.doesNotMatch(text(s.inputs()[3]), /chat_context/, 'nothing new for the branch');
  await s.agent.send(s.id, { text: 'back here' });
  assert.match(text(s.inputs()[4]), /#3 Boots: Doc Martens, 42[^]*Branches of this chat: "Black boots"/, 'the parent hears of the item and the branch');
});

test('a branch that never chose its items still sees them all; titles of new ones follow', async (t) => {
  const s = await setup(t, [[{ text: 'one' }], [{ text: 'two' }], [{ text: 'three' }]]);
  await s.context.save(s.id, { title: 'Taste', text: 'Velvet' });
  const { id } = await s.chats.branch(s.id, { title: 'B', device: 'pc' });
  await s.agent.send(id, { text: 'a' });
  await s.context.save(s.id, { title: 'Budget', text: '500 TL' });
  await s.agent.send(id, { text: 'b' });
  assert.match(text(s.inputs()[1]), /titles only[^]*#2 Budget\n/);
  assert.doesNotMatch(text(s.inputs()[1]), /500 TL|Taste/);
  fs.writeFileSync(s.files.sessions, ''); // another computer
  await s.agent.send(id, { text: 'c' });
  assert.match(text(s.inputs().at(-1)), /Before anything else[^]*#1 Taste: Velvet[^]*Assistant: two/);
});

test('a moved chat hears of its new parent, new numbers, and the items to choose from, once', async (t) => {
  const s = await setup(t, [[{ text: 'one' }], [{ text: 'two' }], [{ text: 'three' }]]);
  await s.context.save(s.id, { title: 'Boots', text: 'black' });
  await s.agent.send(s.id, { text: 'a' });
  const fashion = s.chats.create('pc');
  fashion.title = 'Fashion';
  await s.chats.save(fashion);
  await s.context.save(fashion.id, { title: 'Size', text: '42' });
  const { ids, from, to } = await s.chats.move(s.id, fashion.id);
  await s.context.transfer(ids, from, to);
  await s.agent.send(s.id, { text: 'b' });
  const news = text(s.inputs()[1]);
  assert.ok(s.runs()[1].includes('--resume'));
  assert.match(news, /The items are now: #2 Boots[^]*is a branch of "Fashion"[^]*Before anything else[^]*disagrees[^]*#1 Size: 42/);
  assert.doesNotMatch(news, /titles only/);
  await s.agent.send(s.id, { text: 'c' });
  assert.doesNotMatch(text(s.inputs()[2]), /chat_context/, 'not repeated, even if Claude did not choose');
});

const answerWith = (...replies) => (e, agent, id) => { if (e.type === 'prompt' && e.prompt) agent.send(id, { text: replies.shift() }); };
const finished = async (s) => { while (s.agent.runs.size) await new Promise((ok) => setTimeout(ok, 10)); };

test('a new topic can continue in a branch, with its pictures, right away or after asking', async (t) => {
  // The two chats run at the same time, so the tests look at what each one ended up with.
  const s = await setup(t, [[{ text: 'Belts it is.' }], [{ tool: 'start_branch', input: { title: 'Winter coats' } }, { slow: 'It continues in Winter coats.', delay: 60 }], [{ text: 'Here are coats.' }]]);
  s.settings.autoBranch = 'auto';
  await s.agent.send(s.id, { text: 'belts' });
  const data = Buffer.from('not really a picture').toString('base64');
  await s.agent.send(s.id, { text: 'and now winter coats', images: [{ mediaType: 'image/png', data }], extra: { openFile: 'a.md' } });
  await finished(s);
  assert.deepEqual(s.errors(), []);
  const event = s.events.find((e) => e.type === 'branched');
  assert.equal(event.undo, true);
  const branch = await s.chats.load(event.id);
  assert.deepEqual([branch.title, branch.parent, branch.from.message], ['Winter coats', s.id, 1]);
  assert.equal(branch.messages.at(-1).content[0].text, 'Here are coats.');
  const sent = s.inputs().find((i) => /branch of "belts"/.test(text(i)));
  assert.match(text(sent), /<parent_conversation>[^]*Belts it is[^]*and now winter coats/);
  assert.ok(sent.some((b) => b.type === 'image' && b.source.data === data), 'the picture goes along');
  assert.doesNotMatch(text(sent).split('</parent_conversation>')[0], /winter coats/, 'the message itself is not repeated');
  assert.match(text(s.mcp()[0].result.content), /being answered there/);
  assert.equal(s.events.find((e) => e.type === 'done' && e.branched)?.chatId, s.id);
});

test('automatic branching asks if it should, and stays when told to', async (t) => {
  const go = { tool: 'start_branch', input: { title: 'Coats' } };
  const s = await setup(t, [[go, { text: 'one' }], [go, go, { text: 'Coats, here.' }], [go, { tool: 'start_branch', input: { title: 'Jackets' } }, { slow: 'Over there.', delay: 60 }], [{ text: 'Jackets.' }], [go, { text: 'off' }]], { onEvent: answerWith('No', 'ok but call it Jackets') });
  s.settings.autoBranch = 'ask';
  for (const m of ['belts', 'coats', 'coats please']) { await s.agent.send(s.id, { text: m }); await finished(s); }
  const said = s.mcp().map((m) => text(m.result.content));
  assert.match(said[0], /only just started/);
  assert.match(said[1], /wants to stay/);
  assert.match(said[2], /wants to stay/, 'not asked twice');
  assert.match(said[3], /answered: "ok but call it Jackets"/);
  assert.match(said[4], /new branch "Jackets"/);
  assert.deepEqual(s.events.filter((e) => e.type === 'branched').map((e) => [e.title, e.undo]), [['Jackets', false]]);
  assert.equal(s.events.filter((e) => e.type === 'prompt' && e.prompt).length, 2);
  s.settings.autoBranch = 'off';
  await s.agent.send(s.id, { text: 'x' });
  assert.match(text(s.mcp().at(-1).result.content), /is off/);
});

test('finishing a branch gives its result to the parent; writing in it opens it again', async (t) => {
  const s = await setup(t, [
    [{ text: 'Bought them.' }], [{ error: "You've hit your limit" }],
    [{ tool: 'run_command', input: { command: 'echo no', purpose: 'x' } }, { text: 'Bought black boots, size 42.' }],
    [{ text: 'Returned.' }], [{ text: 'Returned the boots.' }],
  ], { permissions: 'trust' });
  await s.agent.finish(s.id);
  assert.match(s.errors()[0], /Only a branch/);
  const { id } = await s.chats.branch(s.id, { title: 'Boots', device: 'pc' });
  await s.agent.send(id, { text: 'buy' });
  await s.agent.finish(id);
  const failed = s.events.findLast((e) => e.type === 'error');
  assert.ok(/limit/.test(failed.message) && failed.final, 'explained, without a Retry button');
  assert.equal((await s.chats.load(id)).finished, undefined);

  fs.writeFileSync(s.files.sessions, ''); // Claude Code forgot the conversation, so it gets all of it again
  await s.agent.finish(id);
  assert.match(text(s.inputs().at(-1)), /Assistant: Bought them[^]*finishing this chat/);
  assert.equal(s.mcp()[0].result.isError, true, 'nothing else can happen while finishing');
  let chat = await s.chats.load(id);
  assert.ok(chat.finished);
  assert.match(chat.messages.at(-1).content, /as context item #1:\nBought black boots, size 42/);
  assert.doesNotMatch(JSON.stringify(chat.messages), /app_request/);
  assert.deepEqual((await s.context.list(s.id)).map(describeItem), ['#1 Result of "Boots": Bought black boots, size 42.']);

  await s.agent.send(id, { text: 'send them back' });
  chat = await s.chats.load(id);
  assert.equal(chat.finished, undefined);
  await s.agent.finish(id);
  assert.deepEqual((await s.context.list(s.id)).map(describeItem), ['#1 Result of "Boots": Returned the boots.'], 'updated, not added again');
});

test('a branch without a conversation finishes without asking Claude', async (t) => {
  const s = await setup(t, []);
  const { id } = await s.chats.branch(s.id, { title: 'Empty', device: 'pc' });
  await s.agent.finish(id);
  assert.deepEqual([s.runs().length, s.errors().length], [0, 0]);
  assert.ok((await s.chats.load(id)).finished);
});

test('the assistant can find and read what is no longer in view', async (t) => {
  const s = await setup(t, [
    [{ builtin: 'WebSearch', input: { query: 'boots' }, result: `Black boots https://shop.example/42 ${'x'.repeat(3000)} END` }, { text: 'Found some.' }],
    [{ tool: 'search_chats', input: { query: 'BOOTS shop' } }, { tool: 'read_chat', input: { message: 2, count: 1 } }, { tool: 'read_chat', input: { message: 0 } }, { tool: 'search_chats', input: { query: 'boots shop' } }, { text: 'ok' }],
  ]);
  await s.agent.send(s.id, { text: 'find shoes' });
  await s.agent.send(s.id, { text: 'which link was it?' });
  const [found, one, some, again] = s.mcp().map((m) => text(m.result.content));
  assert.match(found, /^message 2, Result: Black boots https:\/\/shop\.example\/42/);
  assert.match(one, /END/);
  assert.match(some, /\[0\] User: find shoes[^]*\[cut\][^]*Found some/);
  assert.equal(again, found, 'earlier searches do not find themselves');
});

test('Claude Code keeps the whole PATH, whatever its letter case', () => {
  for (const key of ['Path', 'PATH']) {
    const env = claudeEnv({ [key]: 'one' });
    assert.deepEqual(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH'), [key]);
    assert.ok(env[key].endsWith(`${path.delimiter}one`));
  }
});
