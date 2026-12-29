import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { describeItem } from './context.js';
import { extOf, kindOf, looksBinary, safeName } from './library.js';

const str = (description) => ({ type: 'string', description });
const tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  eager_input_streaming: true,
  input_schema: { type: 'object', properties, required, additionalProperties: false },
});

const PATH = 'Path relative to the library, using forward slashes. An absolute path reaches files outside it, which the user must approve.';

/**
 * The full tool list is always sent, in this order, even when Drive is not
 * connected: changing it mid-conversation would invalidate the model's earlier
 * reasoning and the prompt cache.
 */
export const TOOLS = [
  tool('update_plan', 'Show the user a short checklist for the current task. Use it for work with three or more steps, and send the whole list again whenever a step changes status.', {
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: { text: str('The step, in a few words'), status: { type: 'string', enum: ['todo', 'doing', 'done'] } },
        required: ['text', 'status'],
        additionalProperties: false,
      },
    },
  }, ['steps']),
  tool('ask_user', 'Ask the user a question in the chat panel and wait for the answer. Use it when a choice is theirs to make and a wrong guess would waste work.', {
    question: str('One clear question'),
    options: { type: 'array', items: { type: 'string' }, description: 'Two to four short suggested answers. The user can always type their own.' },
  }, ['question']),
  tool('list_files', 'List files and folders.', { path: str(`${PATH} Leave empty for the top of the library.`), recursive: { type: 'boolean' } }),
  tool('search_files', 'Search the library by file name and text content.', { query: str('Text to look for') }, ['query']),
  tool('read_file', 'Read a text file, image or PDF.', {
    path: str(PATH),
    start_line: { type: 'integer', description: 'First line to read, counted from 1' },
    line_count: { type: 'integer', description: 'How many lines to read. Default 2000' },
  }, ['path']),
  tool('write_file', 'Create a file, or replace all of its content. The previous version is kept so the user can undo.', { path: str(PATH), content: str('The complete file content') }, ['path', 'content']),
  tool('edit_file', 'Replace one exact piece of text in a file. Better than write_file for small changes.', {
    path: str(PATH),
    old_text: str('Text to replace. It must appear exactly once unless replace_all is true.'),
    new_text: str('Replacement text'),
    replace_all: { type: 'boolean' },
  }, ['path', 'old_text', 'new_text']),
  tool('move_file', 'Move or rename a file or folder.', { from: str(PATH), to: str(PATH) }, ['from', 'to']),
  tool('delete_file', 'Move a file or folder to the system trash.', { path: str(PATH) }, ['path']),
  tool('save_from_web', 'Download an image, document or other file from a URL into the library.', {
    url: str('Direct http(s) address of the file'),
    folder: str('Library folder. Default "Downloads"'),
    name: str('File name. Taken from the URL when left out.'),
  }, ['url']),
  tool('save_link', 'Save a web link as a bookmark in the library.', { url: str('The address'), title: str('Title'), note: str('Why it was saved'), folder: str('Library folder. Default "Links"') }, ['url']),
  tool('run_command', 'Run a command on this computer: PowerShell on Windows, bash on Linux. It starts in the library folder and cannot read keyboard input.', {
    command: str('The command'),
    purpose: str('What it does, in one short sentence the user will see when approving it'),
    timeout_seconds: { type: 'integer', description: 'Default 120, maximum 1800' },
  }, ['command', 'purpose']),
  tool('open_in_app', 'Show a library file to the user in a Assistttant tab.', { path: str(PATH) }, ['path']),
  tool('remember', 'Save a lasting fact or preference about the user to Memory.md, which later chats read. Only for things the user told you and would want kept.', { fact: str('One short sentence') }, ['fact']),
  tool('save_context', 'Save a lasting fact, preference, decision or result of this chat as a numbered context item, or update an existing item by its number. Items stay in view when older messages no longer are. When something changes, update its item instead of adding a second one. Keep related facts together and each item short, with exact names, numbers, links and paths.', {
    title: str('A few words that say what it is about'),
    text: str('What to keep, usually one to three sentences'),
    number: { type: 'integer', description: 'The item to update. Leave out to add a new one.' },
  }, ['title', 'text']),
  tool('remove_context', 'Remove a context item from this chat because it is wrong or no longer matters. Other chats that use it keep it.', { number: { type: 'integer', description: 'The number of the item' } }, ['number']),
  tool('use_context', 'Add context items of other chats in this session to this chat, by number, and read them. In a new branch, call it first with the items of the parent that the branch needs, or with an empty list if it needs none.', {
    numbers: { type: 'array', items: { type: 'integer' }, description: 'The numbers of the items' },
  }, ['numbers']),
  tool('share_context', 'Give a context item of this chat to its parent or to a branch that needs it. Later changes to the item reach every chat that has it.', {
    number: { type: 'integer', description: 'The number of the item' },
    chats: { type: 'array', items: { type: 'string' }, description: 'Chat ids, or "parent"' },
  }, ['number', 'chats']),
  tool('start_branch', "Continue the user's latest message in a new branch of this chat. Only when <app_context> says automatic branching is on, and the message starts a topic that is clearly separate from this chat and will take several messages. The app moves the message to the branch, where it is answered.", {
    title: str('A short name for the branch, two or three words, in the language of the user'),
  }, ['title']),
  tool('search_chats', 'Search the saved messages of this chat, including tool results and messages you can no longer see. Finds messages that contain every word. Use read_chat to read around a match.', {
    query: str('One or a few words that would appear together'),
    chat: str('Chat id to search instead of this chat, such as the parent'),
    everywhere: { type: 'boolean', description: 'Search all chats instead. Only when the user refers to something from another chat.' },
  }, ['query']),
  tool('read_chat', 'Read saved messages by number, as found with search_chats.', {
    message: { type: 'integer', description: 'The first message to read' },
    count: { type: 'integer', description: 'How many messages. Default 6, maximum 30. With 1, long results are shown in full.' },
    chat: str('Chat id from search_chats. Leave out for this chat.'),
  }, ['message']),
  tool('reminders', 'Set, list or cancel reminders. A reminder shows as a desktop notification while Assistttant is running.', {
    action: { type: 'string', enum: ['set', 'list', 'cancel'] },
    text: str('For set: what to be reminded of'),
    at: str('For set: local date and time, such as 2027-01-31T09:00'),
    id: str('For cancel: the reminder id'),
  }, ['action']),
  tool('browser_open', "Open a page in the app's own web tab, which the user can see. Use it for pages that need interaction, a sign-in or JavaScript. For ordinary reading, WebSearch and WebFetch are faster.", { url: str('The address') }, ['url']),
  tool('browser_read', 'Read the current page in the web tab: its text, plus numbered links, buttons and fields.'),
  tool('browser_click', 'Click a numbered element from the latest browser_read.', { ref: { type: 'integer' }, purpose: str('What the click does, in a few words') }, ['ref', 'purpose']),
  tool('browser_type', 'Type into a numbered field from the latest browser_read. Password fields are refused: ask the user to sign in themselves in the web tab.', { ref: { type: 'integer' }, text: str('Text to enter'), submit: { type: 'boolean', description: 'Press Enter afterwards' } }, ['ref', 'text']),
  tool('browser_screenshot', 'Take a picture of the web tab.'),
  tool('browser_images', 'See every picture on the page open in the web tab. Scrolls to the bottom, then returns numbered picture sheets and a list with the link and address of each picture. Best for boards, galleries and shop results. Icons are left out.', { limit: { type: 'integer', description: 'Most pictures to return, 1 to 100. Default 60. Some pages continue with suggestions, so use the number the page states when it gives one.' } }),
  tool('drive_search', 'Search Google Drive. An empty query lists recent files.', { query: str('Name or content to look for') }),
  tool('drive_read', 'Read a Google Drive file as text, or save it to the library.', { file_id: str('Drive file id'), save_to: str('Library folder to save into instead of reading') }, ['file_id']),
  tool('drive_create', 'Create something in Google Drive.', {
    kind: { type: 'string', enum: ['doc', 'sheet', 'folder', 'upload'], description: 'doc: Google Doc from Markdown. sheet: Google Sheet from CSV. upload: copy a library file.' },
    name: str('Name in Drive'),
    content: str('Markdown for doc, CSV for sheet'),
    library_path: str('For upload: the library file'),
    folder_id: str('Drive folder to create it in'),
  }, ['kind', 'name']),
  tool('drive_update', "Replace the content of an existing Drive file. For a Google Doc send Markdown; for a Sheet send CSV. This replaces everything in it, so read it first.", { file_id: str('Drive file id'), content: str('The complete new content') }, ['file_id', 'content']),
];

const SCHEMAS = new Map(TOOLS.map((t) => [t.name, t.input_schema]));

/** Checks model output against a tool schema. Returns an error message or ''. */
export function validate(name, input) {
  const schema = SCHEMAS.get(name);
  if (!schema) return `Unknown tool: ${name}`;
  const check = (s, value, at) => {
    if (s.type === 'object') {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${at} must be an object`;
      for (const key of s.required ?? []) if (value[key] === undefined) return `${at}.${key} is missing`;
      for (const [key, v] of Object.entries(value)) {
        if (!Object.hasOwn(s.properties, key)) return `${at}.${key} is not a known field`;
        const err = check(s.properties[key], v, `${at}.${key}`);
        if (err) return err;
      }
      return '';
    }
    if (s.type === 'array') {
      if (!Array.isArray(value)) return `${at} must be a list`;
      for (const [i, v] of value.entries()) { const err = check(s.items, v, `${at}[${i}]`); if (err) return err; }
      return '';
    }
    if (s.type === 'integer' ? !Number.isInteger(value) : typeof value !== s.type) return `${at} must be of type ${s.type}`;
    if (s.enum && !s.enum.includes(value)) return `${at} must be one of: ${s.enum.join(', ')}`;
    return '';
  };
  return check(schema, input, 'input');
}

const privateNets = new net.BlockList();
for (const [ip, bits] of /** @type {[string, number][]} */ ([['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]])) privateNets.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of /** @type {[string, number][]} */ ([['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]])) privateNets.addSubnet(ip, bits, 'ipv6');

/** True when a host is this computer or something on the local network. */
export async function isPrivateHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const list = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await dns.lookup(host, { all: true });
  return list.some(({ address, family }) => {
    const mapped = /^::ffff:([\d.]+)$/i.exec(address)?.[1];
    if (mapped) return privateNets.check(mapped, 'ipv4');
    return privateNets.check(address, family === 6 ? 'ipv6' : 'ipv4');
  });
}

export function parseWebUrl(text) {
  let url;
  try { url = new URL(text); } catch { throw new Error(`Not a valid address: ${text}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http and https addresses are allowed');
  return url;
}

export function clip(text, max = 30_000) {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n\n[... ${text.length - 2 * half} characters left out ...]\n\n${text.slice(-half)}`;
}

/** Run a shell command, streaming its output. Stops the whole process tree on abort or timeout. */
export function runShell(command, { cwd, signal, timeout = 120_000, onOutput = (_text) => {}, platform = process.platform }) {
  return new Promise((resolve, reject) => {
    const win = platform === 'win32';
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(ANTHROPIC_|ELECTRON_RUN_AS_NODE$)/.test(key)) delete env[key];
    const child = win
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8\n${command}`], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('/bin/bash', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    const collect = (chunk) => {
      if (output.length < 2_000_000) output += chunk;
      onOutput(chunk);
    };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    const kill = () => {
      if (win) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => child.kill());
      else try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
    signal?.addEventListener('abort', kill, { once: true });
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', kill); };
    child.on('error', (err) => { finish(); reject(err); });
    child.on('close', (code) => { finish(); resolve({ code, output, timedOut }); });
    if (signal?.aborted) kill();
  });
}

const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export class Toolbox {
  /**
   * deps: library(), chats(), context(), google, browser, reminders, trash(abs), shrinkImage(buffer) -> {data, mediaType},
   * openFile(rel), libraryChanged(), fetch
   */
  constructor(deps) { this.deps = { fetch: globalThis.fetch, ...deps }; }

  /** Runs a tool. Returns { content, undo? }; throws an Error whose message goes back to the model. */
  async run(name, input, ctx) {
    const handler = this[name];
    if (!SCHEMAS.has(name) || typeof handler !== 'function') throw new Error(`Unknown tool: ${name}`);
    const result = await handler.call(this, input, ctx);
    return typeof result === 'string' ? { content: result } : result;
  }

  get lib() { return this.deps.library(); }

  async #path(p, ctx, verb) {
    const r = this.lib.resolve(p);
    if (r.internal) throw new Error("That is Assistttant's own data folder and is off limits.");
    if (!r.inside) {
      await ctx.approve({ kind: 'outside', key: `${verb}:${path.dirname(r.abs)}`, title: `${verb} outside the library`, detail: r.abs });
    }
    return r;
  }

  async #publicUrl(text, ctx) {
    const url = parseWebUrl(text);
    if (await isPrivateHost(url.hostname)) {
      await ctx.approve({ kind: 'network', key: url.host, title: 'Connect to an address on your own network', detail: url.href });
    }
    return url;
  }

  update_plan() { return 'Plan shown.'; }

  async ask_user({ question, options = [] }, ctx) { return ctx.ask(question, options); }

  async list_files({ path: p = '', recursive = false }, ctx) {
    const r = await this.#path(p, ctx, 'Read');
    if (!r.inside) {
      const names = await fsp.readdir(r.abs, { withFileTypes: true });
      return names.slice(0, 500).map((d) => d.name + (d.isDirectory() ? '/' : '')).join('\n') || '(empty)';
    }
    const items = recursive ? await this.lib.walk(r.rel, 1000) : await this.lib.list(r.rel);
    return items.slice(0, 1000).map((i) => (i.dir ? `${i.path}/` : `${i.path}  ${i.size} bytes  ${new Date(i.mtime).toISOString().slice(0, 16)}`)).join('\n') || '(empty)';
  }

  async search_files({ query }) {
    const hits = await this.lib.search(query);
    return hits.map((h) => (h.lineNo ? `${h.path}:${h.lineNo}: ${h.line}` : h.path)).join('\n') || 'No matches.';
  }

  async read_file({ path: p, start_line = 1, line_count = 2000 }, ctx) {
    const { abs } = await this.#path(p, ctx, 'Read');
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) throw new Error('That is a folder. Use list_files.');
    if (stat.size > 30_000_000) throw new Error('The file is larger than 30 MB. Use run_command to look at part of it.');
    const buf = await fsp.readFile(abs);
    const ext = extOf(abs);
    if (IMAGE_TYPES[ext]) return { content: [this.#image(buf)] };
    if (ext === 'pdf') {
      return { content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } }] };
    }
    if (looksBinary(buf)) throw new Error(`This is a binary ${ext || 'unknown'} file and cannot be read as text.`);
    const lines = buf.toString('utf8').split(/\r?\n/);
    const from = Math.max(1, start_line);
    const part = lines.slice(from - 1, from - 1 + Math.max(1, line_count));
    const more = from - 1 + part.length < lines.length ? `\n[lines ${from}-${from - 1 + part.length} of ${lines.length}]` : '';
    return clip(part.join('\n'), 120_000) + more || '(empty file)';
  }

  #image(buf) {
    const { data, mediaType } = this.deps.shrinkImage(buf);
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data: data.toString('base64') } };
  }

  async #save(r, data) {
    const backup = await this.lib.backup(r.abs);
    await this.lib.write(r.abs, data);
    this.deps.libraryChanged();
    return { path: r.inside ? r.rel : r.abs, backup };
  }

  async write_file({ path: p, content }, ctx) {
    const r = await this.#path(p, ctx, 'Write');
    const undo = await this.#save(r, content);
    return { content: `${undo.backup ? 'Replaced' : 'Created'} ${undo.path}`, undo };
  }

  async edit_file({ path: p, old_text, new_text, replace_all = false }, ctx) {
    if (!old_text) throw new Error('old_text is empty. Use write_file to create a file.');
    const r = await this.#path(p, ctx, 'Write');
    const buf = await fsp.readFile(r.abs);
    if (looksBinary(buf)) throw new Error('This is not a text file.');
    let text = buf.toString('utf8');
    // The model writes \n; keep the file's own line endings.
    const crlf = text.includes('\r\n');
    if (crlf) text = text.replaceAll('\r\n', '\n');
    const count = text.split(old_text).length - 1;
    if (count === 0) throw new Error('old_text was not found. Read the file again and copy it exactly.');
    if (count > 1 && !replace_all) throw new Error(`old_text appears ${count} times. Include more surrounding text, or set replace_all.`);
    let next = text.split(old_text).join(new_text);
    if (crlf) next = next.replaceAll('\n', '\r\n');
    const undo = await this.#save(r, next);
    return { content: `Edited ${undo.path} (${count} replacement${count > 1 ? 's' : ''})`, undo };
  }

  async move_file({ from, to }, ctx) {
    const a = await this.#path(from, ctx, 'Write');
    const b = await this.#path(to, ctx, 'Write');
    if (a.inside && !a.rel) throw new Error('The library itself cannot be moved.');
    if (await fsp.stat(b.abs).catch(() => null)) throw new Error(`${to} already exists.`);
    await fsp.mkdir(path.dirname(b.abs), { recursive: true });
    await fsp.rename(a.abs, b.abs);
    this.deps.libraryChanged();
    return `Moved ${from} to ${to}`;
  }

  async delete_file({ path: p }, ctx) {
    const r = await this.#path(p, ctx, 'Write');
    if (r.inside && !r.rel) throw new Error('The library itself cannot be deleted.');
    await fsp.stat(r.abs);
    await ctx.approve({ kind: 'delete', key: 'delete', title: 'Move to trash', detail: r.inside ? r.rel : r.abs });
    const backup = await this.lib.backup(r.abs);
    await this.deps.trash(r.abs);
    this.deps.libraryChanged();
    return { content: `Moved ${p} to the trash`, ...(backup && { undo: { path: r.inside ? r.rel : r.abs, backup } }) };
  }

  async save_from_web({ url: text, folder = 'Downloads', name }, ctx) {
    let url = await this.#publicUrl(text, ctx);
    let res;
    for (let hop = 0; ; hop++) {
      if (hop > 8) throw new Error('Too many redirects');
      res = await this.deps.fetch(url, { redirect: 'manual', signal: ctx.signal, headers: { 'user-agent': 'Mozilla/5.0 (compatible; Assistttant desktop)' } });
      const next = res.headers.get('location');
      if (res.status < 300 || res.status >= 400 || !next) break;
      url = await this.#publicUrl(new URL(next, url).href, ctx);
    }
    if (!res.ok) throw new Error(`The server answered ${res.status}`);
    const limit = 200_000_000;
    if (Number(res.headers.get('content-length')) > limit) throw new Error('The file is larger than 200 MB');
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > limit) throw new Error('The file is larger than 200 MB');
      chunks.push(chunk);
    }
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    let base = decodeURIComponent(url.pathname.split('/').pop() || '');
    let file = safeName(name || base, url.hostname);
    const guessed = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'application/pdf': 'pdf', 'text/html': 'html', 'text/plain': 'txt', 'application/zip': 'zip' }[type];
    if (!path.extname(file) && guessed) file += `.${guessed}`;
    const target = this.lib.freePath(folder, file);
    await this.lib.write(target.abs, Buffer.concat(chunks));
    this.deps.libraryChanged();
    return { content: `Saved ${target.rel} (${size} bytes, ${type || 'unknown type'})`, undo: { path: target.rel, backup: null } };
  }

  async save_link(input) {
    const rel = await this.lib.saveLink(input);
    this.deps.libraryChanged();
    return { content: `Saved ${rel}`, undo: { path: rel, backup: null } };
  }

  async run_command({ command, purpose, timeout_seconds = 120 }, ctx) {
    await ctx.approve({ kind: 'command', key: command, title: purpose, detail: command });
    const { code, output, timedOut } = await runShell(command, {
      cwd: this.lib.root,
      signal: ctx.signal,
      timeout: Math.min(Math.max(timeout_seconds, 1), 1800) * 1000,
      onOutput: ctx.output,
    });
    this.deps.libraryChanged();
    const status = timedOut ? `Stopped after ${timeout_seconds} seconds` : `Exit code ${code}`;
    return `${clip(output.trimEnd()) || '(no output)'}\n\n${status}`;
  }

  open_in_app({ path: p }) {
    const r = this.lib.inside(p);
    this.deps.openFile(r.rel);
    return `Opened ${r.rel}`;
  }

  async remember({ fact }) {
    const r = this.lib.inside('Memory.md');
    const old = await fsp.readFile(r.abs, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return '# Memory\n\nWhat Assistttant remembers about you. Edit or delete anything here.\n\n';
      throw err;
    });
    const undo = await this.#save(r, `${old.trimEnd()}\n${old.trimEnd().includes('\n- ') ? '' : '\n'}- ${fact.replace(/\s+/g, ' ').trim()}\n`);
    return { content: 'Remembered.', undo };
  }

  async #item(ctx, number) {
    const items = await this.deps.context().list(ctx.chatId);
    const item = items.find((i) => i.n === number);
    if (!item) throw new Error(items.length ? `There is no item #${number}. The items are: ${items.map((i) => `#${i.n} ${i.title}`).join(', ')}` : 'This chat has no context items yet.');
    return item;
  }

  async save_context({ title, text, number }, ctx) {
    const id = number === undefined ? '' : (await this.#item(ctx, number)).id;
    const { item, undo } = await this.deps.context().save(ctx.chatId, { id, title, text });
    ctx.seen?.(item);
    this.deps.libraryChanged();
    return { content: `${id ? 'Updated' : 'Saved'} ${describeItem(item)}`, undo };
  }

  async remove_context({ number }, ctx) {
    const { item, undo } = await this.deps.context().remove(ctx.chatId, (await this.#item(ctx, number)).id);
    ctx.seen?.({ ...item, updated: null });
    this.deps.libraryChanged();
    return { content: `Removed #${item.n} ${item.title}`, undo };
  }

  async use_context({ numbers }, ctx) {
    const items = await this.deps.context().use(ctx.chatId, numbers);
    for (const item of items) ctx.seen?.(item);
    ctx.picked?.();
    if (items.length) this.deps.libraryChanged();
    return items.length ? `This chat now has:\n${items.map(describeItem).join('\n')}` : 'No items added.';
  }

  async share_context({ number, chats }, ctx) {
    const item = await this.#item(ctx, number);
    const { parent, branches } = await this.deps.chats().family(ctx.chatId);
    const near = [...(parent ? [parent] : []), ...branches];
    const to = chats.map((c) => (c === 'parent' ? parent : near.find((n) => n.id === c)));
    if (!to.length || to.some((c) => !c)) throw new Error(near.length ? `Choose from: ${near.map((n) => `${n.id} "${n.title}"`).join(', ')}` : 'This chat has no parent and no branches.');
    const { undo } = await this.deps.context().share(ctx.chatId, item.id, to.map((c) => c.id));
    this.deps.libraryChanged();
    return { content: `Gave #${item.n} ${item.title} to ${to.map((c) => `"${c.title}"`).join(', ')}`, undo };
  }

  async start_branch({ title }, ctx) { return ctx.branch(title); }

  async search_chats({ query, chat = '', everywhere = false }, ctx) {
    const hits = await this.deps.chats().search(query, everywhere ? {} : { only: chat || ctx.chatId, tools: true });
    return hits.map((h) => `${everywhere ? `chat ${h.chat} "${h.title}", ` : ''}message ${h.i}, ${h.who}: ${h.text}`).join('\n') || 'No matches. Try fewer or other words.';
  }

  async read_chat({ message, count = 6, chat = '' }, ctx) {
    const from = Math.max(0, message);
    const r = await this.deps.chats().read(chat || ctx.chatId, from, Math.min(30, Math.max(1, count)));
    const lines = r.lines.map((l) => `[${l.i}] ${l.who}: ${l.text}`).join('\n\n');
    return `"${r.title}", messages 0 to ${r.total - 1}\n\n${clip(lines, 30_000) || 'Nothing to read here.'}`;
  }

  async reminders({ action, text, at, id }) {
    if (action === 'list') {
      const list = await this.deps.reminders.list();
      return list.map((r) => `${r.id}  ${r.at}  ${r.text}`).join('\n') || 'No reminders.';
    }
    if (action === 'cancel') return (await this.deps.reminders.remove(id ?? '')) ? 'Cancelled.' : 'No reminder has that id.';
    if (!text || !at) throw new Error('text and at are both needed');
    const r = await this.deps.reminders.add(text, at);
    return `Reminder ${r.id} set for ${new Date(r.at).toString()}`;
  }

  async browser_open({ url: text }, ctx) {
    const url = await this.#publicUrl(text, ctx);
    return this.deps.browser.open(ctx.chatId, url.href);
  }
  async browser_read(_input, ctx) { return this.deps.browser.read(ctx.chatId); }
  async #webAction(ctx, title, detail) {
    const origin = this.deps.browser.origin(ctx.chatId);
    await ctx.approve({ kind: 'browser', key: origin, title, detail: `${detail}\non ${origin}` });
    // The page may have moved on while the approval was open.
    if (this.deps.browser.origin(ctx.chatId) !== origin) throw new Error('The page changed before the action was approved. Read it again.');
  }
  async browser_click({ ref, purpose }, ctx) {
    const label = await this.deps.browser.describe(ctx.chatId, ref);
    await this.#webAction(ctx, `Click: ${purpose}`, label);
    return this.deps.browser.click(ctx.chatId, ref);
  }
  async browser_type({ ref, text, submit = false }, ctx) {
    const label = await this.deps.browser.describe(ctx.chatId, ref);
    await this.#webAction(ctx, submit ? 'Type and submit' : 'Type into a page', `${label}: "${text}"`);
    return this.deps.browser.type(ctx.chatId, ref, text, submit);
  }
  async browser_images({ limit = 60 }, ctx) {
    const max = Math.min(100, Math.max(1, limit));
    const { url, list, sheets, failed, more } = await this.deps.browser.pictures(ctx.chatId, { limit: max, signal: ctx.signal });
    if (!list.length) return `No pictures found on ${url}`;
    const address = (p) => (p.src.startsWith('data:') || p.src.length > 400 ? '' : ` ${p.src}`);
    const lines = list.map((p) => `[${p.n}]${p.alt ? ` "${p.alt}"` : ''}${p.link ? ` -> ${p.link.slice(0, 200)}` : ''}${address(p)}`);
    const notes = [
      `${list.length} pictures on ${url}`,
      more ? 'The page has more than this.' : 'That is the whole page.',
      failed.length ? `Could not be drawn: ${failed.join(', ')}` : '',
    ].filter(Boolean).join('\n');
    return { content: [{ type: 'text', text: `${notes}\n\n${clip(lines.join('\n'), 24_000)}` }, ...sheets.map((s) => this.#image(s))] };
  }
  async browser_screenshot(_input, ctx) { return { content: [this.#image(await this.deps.browser.screenshot(ctx.chatId))] }; }

  async drive_search({ query = '' }) {
    const files = await this.deps.google.search(query);
    return files.map((f) => `${f.id}  ${f.name}  [${f.mimeType}]  ${f.modifiedTime}  ${f.webViewLink ?? ''}`).join('\n') || 'Nothing found. Assistttant may only have access to files it created; the user can change that in Settings.';
  }

  async drive_read({ file_id, save_to }) {
    const file = await this.deps.google.download(file_id);
    if (save_to !== undefined) {
      const target = this.lib.freePath(save_to, safeName(file.name));
      await this.lib.write(target.abs, file.data);
      this.deps.libraryChanged();
      return { content: `Saved ${target.rel}`, undo: { path: target.rel, backup: null } };
    }
    if (kindOf(file.name) === 'image' || looksBinary(file.data)) throw new Error('Not a text file. Set save_to, then use read_file on the saved copy.');
    return clip(file.data.toString('utf8'), 120_000);
  }

  async drive_create({ kind, name, content = '', library_path, folder_id }, ctx) {
    const { google } = this.deps;
    const metadata = { name, ...(folder_id && { parents: [folder_id] }) };
    let made;
    if (kind === 'folder') made = await google.createFolder(name, folder_id);
    else if (kind === 'upload') {
      if (!library_path) throw new Error('library_path is needed for upload');
      const { abs } = await this.#path(library_path, ctx, 'Read');
      made = await google.upload({ metadata, data: await fsp.readFile(abs) });
    } else {
      const [mimeType, convertTo] = kind === 'doc'
        ? ['text/markdown', 'application/vnd.google-apps.document']
        : ['text/csv', 'application/vnd.google-apps.spreadsheet'];
      made = await google.upload({ metadata, data: Buffer.from(content), mimeType, convertTo });
    }
    return `Created ${made.name} (id ${made.id}) ${made.webViewLink ?? ''}`;
  }

  async drive_update({ file_id, content }, ctx) {
    const { google } = this.deps;
    const meta = await google.meta(file_id);
    await ctx.approve({ kind: 'drive', key: file_id, title: 'Replace the content of a Drive file', detail: `${meta.name}\n${meta.webViewLink ?? ''}` });
    const mimeType = { 'application/vnd.google-apps.document': 'text/markdown', 'application/vnd.google-apps.spreadsheet': 'text/csv' }[meta.mimeType];
    if (!mimeType && meta.mimeType.startsWith('application/vnd.google-apps')) throw new Error('This kind of Google file cannot be replaced.');
    const res = await google.upload({ id: file_id, data: Buffer.from(content), mimeType: mimeType ?? meta.mimeType });
    return `Updated ${res.name}. Google keeps the earlier version under File > Version history.`;
  }
}
