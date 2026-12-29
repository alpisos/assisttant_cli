import { $, ago, attempt, call, choose, h, markdown, menu, palette, ask, toast } from './util.js';

/** The open chat. `live` holds what is streaming and not yet in `messages`. */
export const C = { id: null, title: '', messages: [], undo: {}, usage: {}, running: false, status: '', prompt: null, queued: [], errors: [], live: freshLive(), attached: [] };
let app; // { settings, openFile, openFileName, showWeb, onUsage, isWorkVisible }
let work = null;
const openSteps = new Set();

function freshLive() { return { text: '', updates: new Map(), tools: new Map(), outputs: new Map(), results: new Map() }; }

const VERBS = {
  update_plan: ['Plan', () => ''], ask_user: ['Asked', (i) => i.question], list_files: ['List', (i) => i.path || 'library'], search_files: ['Search', (i) => i.query],
  read_file: ['Read', (i) => i.path], write_file: ['Write', (i) => i.path], edit_file: ['Edit', (i) => i.path], move_file: ['Move', (i) => `${i.from} to ${i.to}`],
  delete_file: ['Delete', (i) => i.path], save_from_web: ['Save', (i) => i.url], save_link: ['Save link', (i) => i.url], run_command: ['Run', (i) => i.command],
  open_in_app: ['Open', (i) => i.path], remember: ['Remember', (i) => i.fact], reminders: ['Reminders', (i) => [i.action, i.text].filter(Boolean).join(' ')],
  browser_open: ['Browse', (i) => i.url], browser_read: ['Read page', () => ''], browser_click: ['Click', (i) => i.purpose], browser_type: ['Type', (i) => i.text],
  browser_screenshot: ['Screenshot', () => ''], browser_images: ['See pictures', () => ''], drive_search: ['Search Drive', (i) => i.query || 'recent files'], drive_read: ['Read from Drive', (i) => i.file_id],
  drive_create: ['Create in Drive', (i) => i.name], drive_update: ['Update in Drive', (i) => i.file_id],
  start_branch: ['Start branch', (i) => i.title], use_context: ['Use context', (i) => (i.numbers ?? []).map((n) => `#${n}`).join(', ') || 'none'], share_context: ['Share context', (i) => `#${i.number}`],
  save_context: ['Save context', (i) => i.title], remove_context: ['Remove context', (i) => `#${i.number}`],
  search_chats: ['Search chats', (i) => i.query], read_chat: ['Read chat', (i) => `from message ${i.message}`],
  web_search: ['Search web', (i) => i.query], web_fetch: ['Read web', (i) => i.url],
};
const describe = (name, input = {}) => {
  const [verb, detail] = VERBS[name] ?? ['Process', () => ''];
  return [verb, String(detail(input) ?? '')];
};

const blocks = (m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content);
const isContext = (b) => b.type === 'text' && b.text.startsWith('<app_context>');
const atBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 60;
function keepScroll(el, change) {
  const stick = atBottom(el);
  const top = el.scrollTop;
  change();
  el.scrollTop = stick ? el.scrollHeight : top;
}

/** A picture in a chat: a file in the library, or still inline while its task runs. */
function picture({ source }, alt) {
  const src = source.type === 'file' ? `library://pictures/${source.file}` : `data:${source.media_type};base64,${source.data}`;
  const img = h('img', { src, alt });
  img.addEventListener('error', () => img.replaceWith(h('div', { class: 'dim' }, 'This picture is not on this computer yet. It comes with the next sync.')), { once: true });
  return img;
}

// ---------------------------------------------------------------- chat panel

const drawn = new WeakMap(); // sent messages do not change, so their pictures load only once
function userMessage(m) {
  if (!drawn.has(m)) drawn.set(m, drawUserMessage(m));
  return drawn.get(m);
}

function drawUserMessage(m) {
  const parts = blocks(m).filter((b) => !isContext(b) && b.type !== 'tool_result');
  if (!parts.length) return null;
  return h('div', { class: 'msg user' }, parts.map((b) => (b.type === 'image'
    ? picture(b, 'Attached image')
    : h('div', {}, b.text ?? ''))));
}

function assistantMessage(m, answers) {
  const out = [];
  let text = '';
  const sources = new Map();
  const flush = () => {
    if (text.trim()) {
      const el = h('div', { class: 'msg assistant' }, markdown(text));
      if (sources.size) el.append(h('div', { class: 'dim' }, 'Sources: ', [...sources].flatMap(([url, title], i) => [i ? ', ' : '', h('a', { href: url }, title)])));
      out.push(el);
    }
    text = '';
    sources.clear();
  };
  for (const b of blocks(m)) {
    if (b.type === 'text') {
      text += b.text;
      for (const c of b.citations ?? []) if (/^https?:/.test(c.url ?? '')) sources.set(c.url, c.title || new URL(c.url).hostname);
    } else if (b.type === 'tool_use' && b.name === 'ask_user' && answers.has(b.id)) {
      flush();
      out.push(h('div', { class: 'msg assistant' }, b.input.question ?? ''), h('div', { class: 'msg user' }, answers.get(b.id)));
    }
  }
  flush();
  return out;
}

export function renderChat() {
  const log = $('#log');
  const answers = new Map();
  for (const b of C.messages.flatMap(blocks)) {
    if (b.type === 'tool_result' && typeof b.content === 'string' && b.content.startsWith('The user answered: ')) answers.set(b.tool_use_id, b.content.slice(19));
  }
  keepScroll(log, () => {
    log.replaceChildren(
      ...C.messages.flatMap((m, i) => {
        const els = m.role === 'user' ? [userMessage(m)].filter(Boolean) : m.role === 'assistant' ? assistantMessage(m, answers) : m.role === 'note' ? [h('div', { class: 'msg notice' }, m.content)] : [];
        for (const el of els) el.dataset.message = String(i);
        return els;
      }),
      ...C.errors.map((e) => h('div', { class: `msg ${e.notice ? 'notice' : 'error'}` }, e.message, ' ',
        e.settings ? h('button', { onclick: () => app.openSettings() }, 'Open settings') : null,
        !e.notice && !e.final ? h('button', { onclick: retry }, 'Retry') : null)),
      h('div', { id: 'live-text', class: 'msg assistant' }),
      ...(C.running ? [h('div', { id: 'busy' }, C.status || 'Working')] : []),
    );
    liveText();
  });
  $('#chat-title span').textContent = C.title || 'New chat';
  $('#stop').hidden = !C.running;
  $('#send').textContent = C.prompt ? (C.prompt.type === 'question' ? 'Answer' : 'Decline') : C.running ? 'Add' : 'Send';
  $('#input').placeholder = C.prompt?.type === 'approval' ? 'Decline, and say what to do instead' : C.prompt ? 'Type your answer' : C.running ? 'Add a note or change the task' : 'Give Assistttant a task';
  $('#queued').replaceChildren(...C.queued.map((t) => h('div', {}, `Next step will see: ${t}`)));
  $('#attached').replaceChildren(...C.attached.map((p) => h('div', { class: 'chip' }, h('span', { title: p }, p.split('/').pop()),
    h('button', { type: 'button', 'aria-label': `Remove ${p}`, onclick: () => { C.attached = C.attached.filter((x) => x !== p); renderChat(); } }, '×'))));
  renderPrompt();
  app.onUsage(C.usage);
}

let shownPrompt = null;
function renderPrompt() {
  const p = C.prompt;
  if (shownPrompt === (p?.id ?? null)) return;
  shownPrompt = p?.id ?? null;
  const slot = $('#prompt-slot');
  if (!p) { slot.replaceChildren(); return; }
  const answer = (reply) => call('answer', C.id, p.id, reply);
  slot.replaceChildren(h('div', { class: 'prompt', role: 'group', 'aria-label': 'Assistttant is waiting for you' },
    h('h3', {}, p.type === 'question' ? p.question : p.title),
    p.type === 'approval' ? h('pre', {}, p.detail) : null,
    h('div', { class: 'choices' }, p.type === 'question'
      ? p.options.map((o) => h('button', { onclick: () => answer({ text: o }) }, o))
      : [
        h('button', { class: 'primary', onclick: () => answer({ decision: 'allow' }) }, 'Allow'),
        h('button', { onclick: () => answer({ decision: 'always' }) }, ALWAYS[p.kind] ?? 'Allow for this task'),
        h('button', { onclick: () => answer({ decision: 'deny' }) }, 'Decline'),
      ])));
}
const ALWAYS = {
  command: 'Allow this exact command for this task', delete: 'Allow deletions for this task', browser: 'Allow this site for this task',
  outside: 'Allow this folder for this task', drive: 'Allow this file for this task', network: 'Allow this address for this task',
};

let frame = 0;
function liveText() {
  const el = $('#live-text');
  if (el) el.replaceChildren(C.live.text.trim() ? markdown(C.live.text) : '');
}
function scheduleLive() {
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    keepScroll($('#log'), liveText);
    if (work?.isConnected) renderLiveWork();
  });
}

// ---------------------------------------------------------------- work log

function resultView(result) {
  const content = typeof result.content === 'string' ? [{ type: 'text', text: result.content }] : result.content ?? [];
  return h('div', { class: 'output' }, content.map((b) => (b.type === 'image'
    ? picture(b, 'Result')
    : b.type === 'text' ? b.text : `[${b.type}]`)));
}

function step({ id, name, input, result, output, note, running }) {
  const [verb, detail] = describe(name, input);
  const failed = result?.is_error;
  const wrote = ['write_file', 'edit_file'].includes(name) && input?.path;
  const undo = C.undo?.[id];
  const isOpen = openSteps.has(id) || (running && name === 'run_command');
  const body = () => {
    const parts = [];
    if (name === 'write_file' && input?.content) parts.push(h('div', { class: 'output' }, input.content.slice(0, 20000)));
    if (name === 'edit_file' && input?.old_text !== undefined) parts.push(h('div', { class: 'output' }, h('div', { class: 'bad' }, `- ${input.old_text}`), h('div', { class: 'ok' }, `+ ${input.new_text}`)));
    if (name === 'run_command' && detail.includes('\n')) parts.push(h('div', { class: 'output' }, detail));
    if (result) parts.push(resultView(result));
    else if (output) parts.push(h('div', { class: 'output live' }, output));
    return parts;
  };
  const el = h('div', { class: `step${failed ? ' error' : ''}${running ? ' running' : ''}`, 'data-step': id },
    h('div', { class: 'step-head' },
      h('button', { 'aria-expanded': String(isOpen), title: detail, onclick: () => {
        if (openSteps.has(id)) openSteps.delete(id); else openSteps.add(id);
        keepScroll(work.querySelector('.scroll'), () => el.replaceWith(step({ id, name, input, result, output, note, running })));
      } }, h('span', { class: 'verb' }, verb), ' ', detail.split('\n')[0]),
      h('span', { class: 'note dim' }, note ?? '',
        wrote && result && !failed ? h('button', { onclick: () => app.openFile(input.path) }, 'Open') : null,
        undo && undo.device === app.settings().deviceName ? h('button', { onclick: () => undoStep(id) }, 'Undo') : null)),
    isOpen ? body() : null);
  return el;
}

async function undoStep(id) {
  await attempt(async () => {
    await call('undo', C.id, id);
    delete C.undo[id];
    toast('Change undone');
    renderWork();
  });
}

export function mountWork(pane) {
  work = pane;
  renderWork();
}

function currentPlan() {
  const calls = C.messages.flatMap(blocks).filter((b) => b.type === 'tool_use' && b.name === 'update_plan' && Array.isArray(b.input?.steps));
  // A plan belongs to the task that made it: hide it once a later message starts another.
  const lastAsk = C.messages.findLastIndex((m) => m.role === 'user' && blocks(m).some(isContext));
  const last = calls.at(-1);
  if (!last || !C.messages.slice(lastAsk + 1).some((m) => blocks(m).includes(last))) return null;
  return last.input.steps;
}

export function renderWork() {
  if (!work?.isConnected) return;
  const old = work.querySelector('.scroll');
  const stick = !old || atBottom(old);
  const top = old?.scrollTop ?? 0;
  const results = new Map(C.messages.flatMap(blocks).filter((b) => b.tool_use_id).map((b) => [b.tool_use_id, b]));
  const items = [];
  for (const m of C.messages) {
    for (const b of blocks(m)) {
      if (m.role === 'user' && b.type === 'text' && !isContext(b)) items.push(h('div', { class: 'cmd' }, b.text));
      if (b.type === 'thinking' && b.thinking?.trim()) items.push(h('div', { class: 'progress' }, b.thinking.trim()));
      if (b.type === 'tool_use' && b.name !== 'update_plan') {
        const result = results.get(b.id) ?? C.live.results.get(b.id);
        items.push(step({ id: b.id, name: b.name, input: b.input, result, running: !result && C.live.tools.get(b.id)?.running, output: C.live.outputs.get(b.id) }));
      }
      if (b.type === 'server_tool_use' && VERBS[b.name]) {
        const r = results.get(b.id);
        const found = Array.isArray(r?.content) ? `${r.content.length} results` : r?.content?.error_code ? 'failed' : '';
        items.push(step({ id: b.id, name: b.name, input: b.input, note: found, result: Array.isArray(r?.content) ? { content: r.content.map((x) => `${x.title}\n${x.url}`).join('\n\n') } : undefined }));
      }
      if (b.type === 'compaction') items.push(h('div', { class: 'progress' }, 'The earlier conversation was condensed to save space.'));
    }
  }
  const plan = currentPlan();
  const scroll = h('div', { class: 'scroll work' }, items.length || C.running ? items : banner(), h('div', { id: 'live-work' }));
  work.replaceChildren(...(plan ? [h('ul', { class: 'plan', 'aria-label': 'Plan' }, plan.map((s) => h('li', { class: s.status }, s.text)))] : []), scroll);
  renderLiveWork();
  scroll.scrollTop = stick ? scroll.scrollHeight : top;
}

function renderLiveWork() {
  const el = work.querySelector('#live-work');
  if (!el) return;
  const scroll = work.querySelector('.scroll');
  keepScroll(scroll, () => {
    const known = new Set(C.messages.flatMap(blocks).map((b) => b.id));
    el.replaceChildren(
      ...[...C.live.updates.values()].filter((t) => t.trim()).map((t) => h('div', { class: 'progress' }, t)),
      ...[...C.live.tools.entries()].filter(([id, t]) => !known.has(id) && t.name !== 'update_plan').map(([, t]) => h('div', { class: 'step running' }, h('span', { class: 'verb' }, describe(t.name)[0]), t.size ? ` ${t.size.toLocaleString()} characters` : ' ...')),
    );
    for (const [id, text] of C.live.outputs) {
      const node = work.querySelector(`[data-step="${CSS.escape(id)}"] .output.live`);
      if (node) { node.textContent = text; node.scrollTop = node.scrollHeight; }
    }
  });
}

function banner() {
  const s = app.settings();
  const row = (k, v) => [h('dt', {}, k), h('dd', {}, v)];
  return [
    h('dl', { class: 'banner' }, row('Computer', s.deviceName), row('Library', s.libraryPath), row('Model', app.modelName()), row('Sync', app.syncText())),
    s.claudeFound ? h('div', { class: 'dim' }, 'Steps appear here while Assistttant works.')
      : h('div', {}, 'Assistttant CLI needs Claude Code. ', h('button', { class: 'primary', onclick: () => app.openSettings() }, 'Set up')),
  ];
}

// ---------------------------------------------------------------- events

export function onAgent(e) {
  if (e.chatId !== C.id) return;
  if (e.type === 'status') {
    C.running = true;
    C.status = e.status;
    const busy = $('#busy');
    if (busy) busy.textContent = e.status; else renderChat();
  } else if (e.type === 'title') {
    C.title = e.title;
    $('#chat-title span').textContent = e.title;
  } else if (e.type === 'branched') {
    openChat(e.id);
    if (e.undo) toast(`"${e.title}" is a new topic, so it continues in its own branch.`, false, ['Undo', () => attempt(async () => openChat(await call('undoBranch', e.id)))], 20_000);
  } else if (e.type === 'stream-start') {
    C.live.text = '';
    C.live.updates.clear();
    scheduleLive();
  } else if (e.type === 'text') { C.live.text += e.text; scheduleLive(); }
  else if (e.type === 'update') { C.live.updates.set(e.index, (C.live.updates.get(e.index) ?? '') + e.text); scheduleLive(); }
  else if (e.type === 'tool-start') { C.live.tools.set(e.id, { name: e.name, index: e.index, size: 0 }); scheduleLive(); }
  else if (e.type === 'tool-size') { for (const t of C.live.tools.values()) if (t.index === e.index) t.size = e.size; scheduleLive(); }
  else if (e.type === 'tool-run') { C.live.tools.set(e.id, { ...C.live.tools.get(e.id), running: true }); renderWork(); }
  else if (e.type === 'tool-output') {
    const first = !C.live.outputs.has(e.id);
    C.live.outputs.set(e.id, ((C.live.outputs.get(e.id) ?? '') + e.text).slice(-20000));
    if (first) renderWork(); else scheduleLive();
  } else if (e.type === 'tool-result') { C.live.results.set(e.result.tool_use_id, e.result); if (e.undo) C.undo[e.result.tool_use_id] = e.undo; renderWork(); }
  else if (e.type === 'message') { C.messages.push(e.message); C.live = freshLive(); renderChat(); renderWork(); }
  else if (e.type === 'queued') { C.queued = e.texts; renderChat(); }
  else if (e.type === 'prompt') { C.prompt = e.prompt; renderChat(); }
  else if (e.type === 'usage') { C.usage = e.usage; app.onUsage(C.usage); }
  else if (e.type === 'error' || e.type === 'notice') { C.errors.push({ ...e, notice: e.type === 'notice' }); renderChat(); }
  else if (e.type === 'done') {
    Object.assign(C, { running: false, prompt: null, queued: [], live: freshLive() });
    if (e.messages) C.messages = e.messages;
    if (e.unsent.length) { const input = $('#input'); input.value = [...e.unsent, input.value].filter(Boolean).join('\n'); grow(); }
    renderChat();
    renderWork();
    if (app.settings().speak && !e.stopped && !e.failed) speak();
  }
}

function speak() {
  const text = blocks(C.messages.findLast((m) => m.role === 'assistant') ?? { content: [] }).filter((b) => b.type === 'text').map((b) => b.text).join('');
  speechSynthesis.cancel();
  if (text.trim()) speechSynthesis.speak(new SpeechSynthesisUtterance(markdown(text).textContent.slice(0, 3000)));
}

// ---------------------------------------------------------------- actions

function grow() {
  const input = $('#input');
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
}

/** Put a suggested task in the chat box without sending it. */
export function suggest(text) {
  const input = $('#input');
  input.value = text;
  grow();
  input.focus();
}

export function newChat() {
  speechSynthesis.cancel();
  Object.assign(C, { id: null, title: '', messages: [], undo: {}, usage: {}, running: false, status: '', prompt: null, queued: [], errors: [], live: freshLive() });
  openSteps.clear();
  renderChat();
  renderWork();
  app.onChats();
  $('#input').focus();
}

/** `message` is the number of a message to show, for search results. */
export async function openChat(id, message = -1) {
  await attempt(async () => {
    const chat = await call('chat', id);
    speechSynthesis.cancel();
    Object.assign(C, { id, title: chat.title, messages: chat.messages, undo: chat.undo, usage: chat.usage, running: chat.run.running, status: chat.run.status ?? '', prompt: chat.run.prompt ?? null, queued: chat.run.queued ?? [], errors: [], live: freshLive() });
    openSteps.clear();
    renderChat();
    renderWork();
    app.onChats();
    $('#log').scrollTop = $('#log').scrollHeight;
    const found = message >= 0 && $(`#log [data-message="${message}"]`);
    if (found) { found.classList.add('found'); found.scrollIntoView({ block: 'center' }); }
  });
}

/** Steps that Claude does for a chat without a message. The chat is opened, so its progress shows. */
async function runOn(id, name) {
  if (id !== C.id) await openChat(id);
  C.errors = [];
  await attempt(() => call(name, id));
}

/** Start a chat from another one, at one of its messages or at its end. */
async function branch(id, message = -1) {
  const title = await ask('What is the new branch about?', { value: '', action: 'Create' });
  if (!title) return;
  await attempt(async () => { await openChat(await call('branchChat', id, title, message)); $('#input').focus(); });
}

async function renameChat(chat) {
  const title = await ask('Chat name', { value: chat.title, action: 'Rename' });
  if (title) await attempt(async () => { await call('renameChat', chat.id, title); if (chat.id === C.id) { C.title = title; renderChat(); } });
}

async function removeChat(id) {
  const chat = await listed(id);
  if (!chat) return;
  const later = 'You can restore it for 30 days, under Deleted in the Sessions tab.';
  const how = chat.branches
    ? await choose(`Delete "${chat.title}"? If you delete only this chat, its branches move up a level. ${later}`, [['Only this chat', 'one'], [`Also its ${chat.branches === 1 ? 'branch' : `${chat.branches} branches`}`, 'all']])
    : await ask(`Delete "${chat.title}"? ${later}`, { action: 'Delete' });
  if (how) await attempt(async () => { if ((await call('deleteChat', id, how === 'all')).includes(C.id)) newChat(); });
}

const listed = async (id) => (await attempt(() => call('chats')))?.find((c) => c.id === id);
const chatActions = (chat) => [
  ['Open context', () => app.openContext(chat.id, chat.title)],
  ['New branch', () => branch(chat.id)],
  ...(!chat.parent ? [] : [chat.finished ? ['Reopen', () => attempt(() => call('reopenChat', chat.id))] : ['Finish', () => runOn(chat.id, 'finishChat')]]),
  ['Refresh now', () => runOn(chat.id, 'refreshChat')],
  ['Rename', () => renameChat(chat)],
  ['Move to...', () => chooseParent(chat)],
  ['Delete', () => removeChat(chat.id)],
];

/** Chats as [chat, depth, titles above it]: the session used last comes first, branches follow their parent in the order they were made. */
function inTree(list) {
  const rows = [];
  const below = (c) => list.filter((x) => x.parent === c.id).sort((a, b) => String(a.created).localeCompare(String(b.created)));
  const seen = new Set();
  const latest = (c, path = []) => (path.includes(c) ? '' : [String(c.updated), ...below(c).map((x) => latest(x, [...path, c]))].sort().at(-1));
  const add = (c, above) => {
    if (seen.has(c)) return;
    seen.add(c);
    rows.push([c, above.length, above]);
    for (const x of below(c)) add(x, [...above, c.title]);
  };
  const roots = list.filter((c) => !c.parent).map((c) => [latest(c), c]).sort((a, b) => b[0].localeCompare(a[0]));
  for (const [, c] of roots) add(c, []);
  for (const c of list) add(c, []);
  return rows;
}

let moved = null; // Undo reverses the last move, so only that one offers it
/** Put a chat, with its branches, under another chat, or on its own (parent null). */
export async function moveChat(chat, parent) {
  await attempt(async () => {
    if (!(await call('moveChat', chat.id, parent?.id ?? null))) return;
    moved?.remove();
    moved = toast(parent ? `Moved "${chat.title}" under "${parent.title}".` : `"${chat.title}" is now its own session.`, false, ['Undo', undoMove]);
  });
}
export const undoMove = () => attempt(async () => { await call('undoMove'); moved?.remove(); toast('Moved back'); });

/** The same as dragging, for the keyboard. */
function chooseParent(chat) {
  palette(`Move "${chat.title}" under`, async (query) => {
    const rows = inTree(await call('chats'));
    const own = new Set([chat.id]);
    for (const [c] of rows) if (own.has(c.parent)) own.add(c.id);
    const fits = (title) => title.toLowerCase().includes(query.toLowerCase());
    return [
      ...(chat.parent && fits('Its own session') ? [['Its own session', () => moveChat(chat, null)]] : []),
      ...rows.filter(([c]) => !own.has(c.id) && c.id !== chat.parent && fits(c.title)).map(([c, depth]) => [c.title, () => moveChat(chat, c), '', null, query ? 0 : depth]),
    ];
  });
}

/** The right-click menu of a chat, the same everywhere. */
export async function chatMenu(id, x, y) {
  const chat = await listed(id);
  if (chat) menu(chatActions(chat), x, y);
}
chatMenu.rename = renameChat;
chatMenu.remove = removeChat;

async function retry() {
  C.errors = [];
  C.running = true;
  C.status = 'Thinking';
  renderChat();
  await call('retry', C.id);
}

let sending = false;
async function submit() {
  const input = $('#input');
  const text = input.value.trim();
  if ((!text && !C.attached.length) || sending) return;
  speechSynthesis.cancel();
  sending = true;
  const attachments = C.attached;
  try {
    C.errors = [];
    C.attached = [];
    input.value = '';
    grow();
    const id = await call('send', { chatId: C.id, text, attachments, openFile: app.openFileName() });
    if (id !== C.id) await openChat(id);
    else renderChat();
    $('#log').scrollTop = $('#log').scrollHeight;
  } catch (err) {
    input.value = text;
    C.attached = attachments;
    grow();
    renderChat();
    toast(err.message);
  } finally {
    sending = false;
  }
}

export function attach(paths) {
  C.attached = [...new Set([...C.attached, ...paths])];
  renderChat();
  $('#input').focus();
}

/** Copy dropped or pasted files into the library and return their paths there. */
export async function importFiles(files, folder) {
  const out = [];
  for (const file of files) {
    const real = window.assistttant.pathOf(file);
    if (real) out.push(...(await call('addPaths', [real], folder)));
    else out.push(await call('addData', file.name || 'Pasted image.png', await file.arrayBuffer(), folder));
  }
  return out;
}

export function showHistory() {
  palette('Search all your chats', async (query) => {
    const [list, hits] = await Promise.all([call('chats'), query.length > 1 ? call('searchChats', query) : []]);
    // Everything is shown as a tree. Matches of a search stand alone, with the chats above them named.
    const titles = inTree(list).filter(([c]) => c.title.toLowerCase().includes(query.toLowerCase())).map(([c, depth, above]) => {
      const when = c.running ? 'running' : c.conflict ? 'conflict copy' : c.finished ? 'finished' : ago(c.updated);
      return [c.title, () => openChat(c.id), query && above.length ? `${above.join(' / ')}, ${when}` : when, chatActions(c), query ? 0 : depth];
    });
    return [...titles.slice(0, query ? 20 : 60), ...hits.map((hit) => [hit.text, () => openChat(hit.chat, hit.i), `${hit.title}, ${ago(hit.updated)}`])];
  });
}

export function initChat(hooks) {
  app = hooks;
  const input = $('#input');
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    if (e.key === 'Escape' && C.running) call('stop', C.id);
  });
  input.addEventListener('paste', (e) => {
    const files = [...e.clipboardData.files];
    if (!files.length) return;
    e.preventDefault();
    attempt(async () => attach(await importFiles(files, 'Inbox')));
  });
  $('#composer').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  $('#stop').addEventListener('click', () => call('stop', C.id));
  $('#new-chat').addEventListener('click', newChat);
  $('#chat-title').addEventListener('click', showHistory);
  $('#chat-title').addEventListener('contextmenu', (e) => { if (C.id) chatMenu(C.id, e.clientX, e.clientY); });
  $('#log').addEventListener('contextmenu', (e) => {
    const message = /** @type {HTMLElement} */ (e.target).closest('[data-message]');
    if (!message || !C.id || String(getSelection())) return; // selected text gets the Copy menu
    e.preventDefault();
    menu([['Branch from here', () => branch(C.id, Number(message.dataset.message))]], e.clientX, e.clientY);
  });
  $('#attach').addEventListener('click', () => attempt(async () => attach(await call('pickFiles', 'Inbox'))));
  const panel = $('#chat');
  panel.addEventListener('dragover', (e) => { e.preventDefault(); panel.classList.add('dropping'); });
  panel.addEventListener('dragleave', (e) => { if (!panel.contains(e.relatedTarget)) panel.classList.remove('dropping'); });
  panel.addEventListener('drop', (e) => {
    e.preventDefault();
    panel.classList.remove('dropping');
    const own = e.dataTransfer.getData('application/x-assistttant-path');
    if (own) attach([own]);
    else if (e.dataTransfer.files.length) { const files = [...e.dataTransfer.files]; attempt(async () => attach(await importFiles(files, 'Inbox'))); }
    else { const text = e.dataTransfer.getData('text/plain'); if (text) { input.value += text; grow(); input.focus(); } }
  });
  renderChat();
}
