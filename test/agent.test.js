import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { Agent, buildRequest, costOf, repairHistory, SYSTEM } from '../src/main/agent.js';
import { ChatStore, Reminders } from '../src/main/chats.js';
import { Library } from '../src/main/library.js';
import { isPrivateHost, runShell, Toolbox, TOOLS, validate } from '../src/main/tools.js';
import { historyProblem, mockClaude } from './mock-claude.js';

const use = (id, name, input, extra) => ({ type: 'tool_use', id, name, input, ...extra });
const say = (text) => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' });
const tools = (...content) => ({ content, stop_reason: 'tool_use' });

async function setup(t, script, { permissions = 'ask', onEvent = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistttant-agent-'));
  const library = new Library(path.join(dir, 'lib'), path.join(dir, 'history'));
  const mock = await mockClaude(script);
  t.after(() => { mock.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const chats = new ChatStore(library);
  const events = [];
  const trashed = [];
  const toolbox = new Toolbox({
    library: () => library, reminders: new Reminders(library), libraryChanged() {}, openFile() {}, google: {}, browser: {},
    shrinkImage: (b) => ({ data: b, mediaType: 'image/png' }),
    trash: async (abs) => { trashed.push(abs); fs.rmSync(abs, { recursive: true }); },
  });
  const agent = new Agent({
    chats: () => chats, client: () => new Anthropic({ apiKey: 'test', baseURL: mock.url, maxRetries: 0 }),
    settings: () => ({ model: 'claude-opus-5-6', effort: 'medium', permissions, deviceName: 'pc' }),
    toolbox, context: async () => 'Time: now', saved() {},
    emit: (e) => { events.push(e); onEvent(e, agent, id); },
  });
  const chat = chats.create('pc');
  const id = chat.id;
  await chats.save(chat);
  return { agent, chats, id, mock, events, library, trashed, load: () => chats.load(id) };
}

test('writes a file, then answers; the request is well formed', async (t) => {
  const s = await setup(t, [tools({ type: 'thinking', thinking: 'Writing the note.' }, use('a', 'write_file', { path: 'Notes/hi.md', content: 'hello' })), say('Done.')]);
  await s.agent.send(s.id, { text: 'make a note' });
  assert.equal(fs.readFileSync(path.join(s.library.root, 'Notes/hi.md'), 'utf8'), 'hello');
  assert.equal(s.mock.requests.length, 2);
  const { body, headers } = s.mock.requests[0];
  assert.equal(body.system, SYSTEM);
  assert.equal(body.fallbacks, 'default');
  assert.match(headers['anthropic-beta'], /compact-2026-01-12/);
  assert.equal(body.betas, undefined);
  const second = s.mock.requests[1].body;
  assert.deepEqual(second.messages.slice(0, 1), body.messages, 'history is append-only');
  assert.equal(second.messages[1].content[0].signature, 'sig', 'thinking is passed back unchanged');
  const chat = await s.load();
  assert.equal(chat.undo.a.path, 'Notes/hi.md');
  assert.ok(chat.usage.cost > 0);
  assert.equal(chat.title, 'make a note');
});

test('a message sent mid-task reaches the next step', async (t) => {
  const s = await setup(t, [
    async () => { await s.agent.send(s.id, { text: 'use French' }); return tools(use('a', 'write_file', { path: 'x.md', content: '1' })); },
    say('ok'),
  ]);
  await s.agent.send(s.id, { text: 'go' });
  const last = s.mock.requests[1].body.messages.at(-1).content;
  assert.deepEqual(last.map((b) => b.type), ['tool_result', 'text']);
  assert.equal(last[1].text, 'use French');
});

test('a message sent during a paused web search waits one more step', async (t) => {
  const s = await setup(t, [
    async () => { await s.agent.send(s.id, { text: 'shorter' }); return tools({ type: 'server_tool_use', id: 'srv', name: 'web_search', input: { query: 'q' } }, use('a', 'list_files', {})); },
    { content: [{ type: 'web_search_tool_result', tool_use_id: 'srv', content: [] }, { type: 'text', text: 'Found.' }], stop_reason: 'end_turn' },
    say('Shorter.'),
  ]);
  await s.agent.send(s.id, { text: 'go' });
  assert.equal(s.mock.requests.length, 3, JSON.stringify(s.events.filter((e) => e.type === 'error')));
  assert.equal(s.mock.requests[2].body.messages.at(-1).content[0].text, 'shorter');
});

test('pause_turn resumes without an extra message', async (t) => {
  const s = await setup(t, [
    { content: [{ type: 'server_tool_use', id: 'srv', name: 'web_search', input: { query: 'q' } }], stop_reason: 'pause_turn', container: { id: 'box', expires_at: '' } },
    { content: [{ type: 'web_search_tool_result', tool_use_id: 'srv', content: [] }, { type: 'text', text: 'Found.' }], stop_reason: 'end_turn' },
  ]);
  await s.agent.send(s.id, { text: 'search' });
  assert.equal(s.mock.requests[1].body.messages.at(-1).role, 'assistant');
  assert.equal(s.mock.requests[1].body.container, 'box');
});

test('questions wait for the answer typed in chat', async (t) => {
  const s = await setup(t, [tools(use('a', 'ask_user', { question: 'Which colour?', options: ['Red'] })), say('ok')], {
    onEvent: (e, agent, id) => { if (e.type === 'prompt' && e.prompt) agent.send(id, { text: 'Blue' }); },
  });
  await s.agent.send(s.id, { text: 'go' });
  assert.match(s.mock.requests[1].body.messages.at(-1).content[0].content, /Blue/);
});

test('approvals: decline with a reason, allow once, allow for the task', async (t) => {
  const replies = [{ text: 'no, list them instead' }, { decision: 'always' }];
  let prompts = 0;
  const s = await setup(t, [
    tools(use('a', 'run_command', { command: 'echo one', purpose: 'x' })),
    tools(use('b', 'run_command', { command: 'echo two', purpose: 'x' })),
    tools(use('c', 'run_command', { command: 'echo two', purpose: 'x' })),
    say('ok'),
  ], { onEvent: (e, agent, id) => { if (e.type === 'prompt' && e.prompt) { prompts++; agent.answer(id, e.prompt.id, replies.shift()); } } });
  await s.agent.send(s.id, { text: 'go' });
  const result = (n) => s.mock.requests[n].body.messages.at(-1).content[0];
  assert.equal(result(1).is_error, true);
  assert.match(result(1).content, /list them instead/);
  assert.match(result(2).content, /two[\s\S]*Exit code 0/);
  assert.match(result(3).content, /two/);
  assert.equal(prompts, 2);
});

test('stopping mid-command leaves a chat that can continue', async (t) => {
  const s = await setup(t, [
    tools(use('a', 'run_command', { command: process.platform === 'win32' ? 'Start-Sleep 30' : 'sleep 30', purpose: 'wait' }), use('b', 'list_files', {})),
    say('Hello again.'),
  ], { permissions: 'trust', onEvent: (e, agent, id) => { if (e.type === 'tool-run' && e.id === 'a') setTimeout(() => agent.stop(id), 300); } });
  const began = Date.now();
  await s.agent.send(s.id, { text: 'go' });
  assert.ok(Date.now() - began < 15_000);
  assert.equal(s.events.at(-1).stopped, true);
  await s.agent.send(s.id, { text: 'still there?' });
  assert.equal(s.mock.requests.length, 2, JSON.stringify(s.events.filter((e) => e.type === 'error')));
});

test('stopping while text streams keeps the partial reply', async (t) => {
  const s = await setup(t, [{ ...say('word '.repeat(200)), delay: 20 }, say('ok')], {
    onEvent: (e, agent, id) => { if (e.type === 'text') setTimeout(() => agent.stop(id), 60); },
  });
  await s.agent.send(s.id, { text: 'talk' });
  const chat = await s.load();
  assert.match(chat.messages.at(-1).content[0].text, /^word/);
  await s.agent.send(s.id, { text: 'next' });
  assert.equal(s.mock.requests.length, 2);
});

test('bad tool input is returned to the model, not run', async (t) => {
  const s = await setup(t, [tools(use('a', 'write_file', { path: 'x.md' })), { content: [use('b', 'write_file', { path: 'y.md', content: 'cut' })], stop_reason: 'max_tokens' }, say('ok')]);
  await s.agent.send(s.id, { text: 'go' });
  assert.match(s.mock.requests[1].body.messages.at(-1).content[0].content, /content is missing/);
  assert.equal(fs.existsSync(path.join(s.library.root, 'y.md')), false);
});

test('API errors are explained and can be retried', async (t) => {
  const s = await setup(t, [{ status: 400, error: 'credit balance is too low' }, say('ok')]);
  await s.agent.send(s.id, { text: 'go' });
  assert.match(s.events.find((e) => e.type === 'error').message, /credit balance/);
  await s.agent.retry(s.id);
  assert.equal((await s.load()).messages.at(-1).content[0].text, 'ok');
});

test('an expired web sandbox is dropped and the request repeated', async (t) => {
  const s = await setup(t, [{ status: 400, error: 'container box not found' }, say('ok')]);
  const chat = await s.load();
  chat.container = 'box';
  await s.chats.save(chat);
  await s.agent.send(s.id, { text: 'go' });
  assert.equal(s.mock.requests[1].body.container, undefined);
});

test('files: outside paths need approval, internal data is off limits, undo data is kept', async (t) => {
  const outside = path.join(os.tmpdir(), 'assistttant-outside.txt');
  const asked = [];
  const s = await setup(t, [
    tools(
      use('a', 'write_file', { path: '../../escape.txt', content: 'x' }), use('b', 'read_file', { path: outside }),
      use('c', 'write_file', { path: '.assistttant/chats/x.json', content: 'x' }), use('d', 'delete_file', { path: '' }),
    ), say('ok'),
  ], { onEvent: (e, agent, id) => { if (e.type === 'prompt' && e.prompt) { asked.push(e.prompt.title); agent.answer(id, e.prompt.id, { decision: 'deny' }); } } });
  await s.agent.send(s.id, { text: 'go' });
  const results = s.mock.requests[1].body.messages.at(-1).content;
  assert.ok(results.every((r) => r.is_error));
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

test('repairHistory fixes every way a turn can be cut short', () => {
  const user = { role: 'user', content: 'hi' };
  const more = { role: 'user', content: 'more' };
  const cases = [
    [user, { role: 'assistant', content: [use('a', 'x', {}), use('b', 'x', {})] }],
    [user, { role: 'assistant', content: [use('a', 'x', {}), use('b', 'x', {})] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'k' }] }],
    [user, { role: 'assistant', content: [{ type: 'server_tool_use', id: 's', name: 'web_search', input: {} }] }],
    [user, { role: 'assistant', content: [{ type: 'server_tool_use', id: 's', name: 'web_search', input: {} }, use('a', 'x', {})] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'k' }] }],
    [user],
  ];
  for (const messages of cases) {
    repairHistory(messages);
    assert.equal(historyProblem([...messages, more]), '');
  }
});

test('requests, schemas and prices', async () => {
  const chat = { messages: [{ role: 'user', content: 'x' }] };
  const haiku = buildRequest(chat, { model: 'claude-haiku-5-5', effort: 'low' });
  assert.equal(haiku.fallbacks, undefined);
  assert.equal(costOf('claude-opus-5-6', { input_tokens: 1e6, output_tokens: 1e6 }), 24);
  for (const t of TOOLS) assert.equal(typeof Toolbox.prototype[t.name], 'function', t.name);
  assert.match(validate('update_plan', { steps: [{ text: 'a', status: 'later' }] }), /one of/);
  assert.equal(await isPrivateHost('192.168.1.1'), true);
  assert.equal(await isPrivateHost('[::ffff:127.0.0.1]'), true);
  assert.equal(await isPrivateHost('8.8.8.8'), false);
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
