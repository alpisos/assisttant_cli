import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { INTERNAL } from './library.js';

const ID = /^[\w ().-]{1,160}$/;
const PICTURE = /^[0-9a-f]{64}\.(png|jpg|gif|webp)$/;
const PICTURE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const PICTURES = `${INTERNAL}/pictures/`;

/** Is this library path a picture from a chat? */
export const isPicture = (rel) => rel.startsWith(PICTURES);

const isInline = (b) => b?.type === 'image' && b.source?.type === 'base64' && typeof b.source.data === 'string' && b.source.media_type in PICTURE_TYPES;
/** Every image block in a chat, including those inside tool results. */
const imagesIn = (blocks) => (Array.isArray(blocks) ? blocks.flatMap((b) => (b?.type === 'image' ? [b] : b?.type === 'tool_result' ? imagesIn(b.content) : [])) : []);
const chatImages = (chat) => (chat.messages ?? []).flatMap((m) => imagesIn(m.content));

/** A sync conflict copy of a chat counts as the chat it came from. */
export const baseId = (chatId) => chatId.split(' (conflict')[0];

async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, 'utf8'));
}

/**
 * Lower case without accents, one character for one, so positions still match the original:
 * "kadikoy" finds "Kadıköy".
 */
export const fold = (s) => s.replace(/[^\x00-\x7f]/g, (c) => (c === 'ı' ? 'i' : c.normalize('NFKD')[0])).toLowerCase();

const LOOKUPS = new Set(['search_chats', 'read_chat']);
const plain = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n') : '');

/** What a chat says, as { i: message number, who, text }. `tools` adds tool calls and their results. */
function linesOf(messages, tools = false) {
  const out = [];
  const lookups = new Set(); // earlier searches would only find themselves
  const asked = new Map(); // the chat shows an answer together with its question
  for (const [i, m] of messages.entries()) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    for (const b of typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? []) {
      if (b.type === 'text' && b.text && !b.text.startsWith('<app_context>')) out.push({ i, who: m.role === 'user' ? 'User' : 'Assistant', text: b.text });
      if (b.type === 'tool_use' && b.name === 'ask_user') { asked.set(b.id, i); out.push({ i, who: 'Assistant', text: String(b.input?.question ?? '') }); continue; }
      if (b.type === 'tool_result' && asked.has(b.tool_use_id)) { out.push({ i: asked.get(b.tool_use_id), who: 'User', text: plain(b.content).replace(/^The user answered: /, '') }); continue; }
      if (!tools) continue;
      if (b.type === 'tool_use') { if (LOOKUPS.has(b.name)) lookups.add(b.id); else out.push({ i, who: `Assistant used ${b.name}`, text: JSON.stringify(b.input) }); }
      if (b.type === 'tool_result' && !lookups.has(b.tool_use_id) && plain(b.content)) out.push({ i, who: 'Result', text: plain(b.content) });
    }
  }
  return out;
}

const MAKES_FILES = new Set(['write_file', 'edit_file', 'save_from_web', 'save_link', 'drive_read']);

/** What a chat did with files, in order: ['attach', 'a.md, b.md'], ['add', path], ['remove', path] or ['move', from, to]. */
function fileSteps(messages) {
  const out = [];
  const calls = new Map();
  for (const m of messages) {
    for (const b of typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? []) {
      if (b.type === 'text' && m.role === 'user') {
        const list = /(?:^|\n)\[Attached from the library: (.+)\]$/.exec(b.text ?? '');
        if (list) out.push(['attach', list[1]]);
      }
      if (b.type === 'tool_use') calls.set(b.id, b);
      const call = b.type === 'tool_result' && !b.is_error && calls.get(b.tool_use_id);
      if (!call) continue;
      if (MAKES_FILES.has(call.name)) {
        const made = /^(?:Created|Replaced|Edited|Saved) (.+?)(?: \(\d+ (?:replacements?|bytes)\b.*\))?$/.exec(plain(b.content).split('\n')[0]);
        if (made) out.push(['add', made[1]]);
      }
      if (call.name === 'move_file') out.push(['move', call.input.from, call.input.to]);
      if (call.name === 'delete_file') out.push(['remove', call.input.path]);
    }
  }
  return out;
}

/**
 * One JSON file per chat inside the library, so chats sync like any other file.
 * Pictures are separate files named after their content, so the same picture is
 * stored and synced once and a chat file stays small however many it shows.
 *
 * Chats form trees. A branch names its `parent`, and every chat of a tree has the
 * same `tree` id, which stays the same when chats around it are moved or deleted.
 * A chat without one is the start of its own.
 */
export class ChatStore {
  constructor(library) {
    this.library = library;
    this.dir = path.join(library.root, INTERNAL, 'chats');
    this.pictureDir = path.join(library.root, ...PICTURES.split('/'));
    fs.mkdirSync(this.dir, { recursive: true });
    this.index = new Map();
    this.open = new Map(); // chats with a task running: memory is newer than disk
    this.converting = new Set();
    this.queues = new Map();
  }

  /** Writes to one chat happen one after another. */
  #inTurn(id, job) {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(job);
    const settled = run.catch(() => {}).then(() => { if (this.queues.get(id) === settled) this.queues.delete(id); });
    this.queues.set(id, settled);
    return run;
  }

  picturePath(name) {
    if (!PICTURE.test(name)) throw new Error('Invalid picture name');
    return path.join(this.pictureDir, name);
  }

  /** Store a picture and return the source that refers to it. */
  async #store(source) {
    const buf = Buffer.from(source.data, 'base64');
    if (buf.toString('base64') !== source.data) return source; // would not come back identical, so leave it
    const file = `${createHash('sha256').update(buf).digest('hex')}.${PICTURE_TYPES[source.media_type]}`;
    const stat = await fsp.stat(this.picturePath(file)).catch(() => null);
    if (stat?.size !== buf.length) await this.library.write(this.picturePath(file), buf);
    return { type: 'file', media_type: source.media_type, file };
  }

  /** Copies of the blocks with their pictures stored as files. The originals may still be on their way to Claude. */
  #moveOut(blocks) {
    return Promise.all(blocks.map(async (b) => {
      if (isInline(b)) return { ...b, source: await this.#store(b.source) };
      if (b?.type === 'tool_result' && imagesIn(b.content).some(isInline)) return { ...b, content: await this.#moveOut(b.content) };
      return b;
    }));
  }

  async #lighten(chat) {
    // By index: a running task can add messages meanwhile.
    for (let i = 0; i < chat.messages.length; i++) {
      const m = chat.messages[i];
      if (imagesIn(m.content).some(isInline)) m.content = await this.#moveOut(m.content);
    }
  }

  #file(id) {
    if (!ID.test(id) || id.startsWith('.')) throw new Error('Invalid chat id');
    return path.join(this.dir, `${id}.json`);
  }

  create(device) {
    const now = new Date().toISOString();
    return { id: `${now.slice(0, 10)}-${randomUUID().slice(0, 8)}`, title: '', created: now, updated: now, device, messages: [], undo: {}, usage: {} };
  }

  async load(id) {
    if (this.open.has(id)) return this.open.get(id);
    const chat = await readJson(this.#file(id));
    // The file name decides the id, so a sync conflict copy opens as its own chat.
    return { undo: {}, usage: {}, ...chat, id };
  }

  async save(chat) {
    const file = this.#file(chat.id);
    chat.updated = new Date().toISOString();
    await this.#inTurn(chat.id, async () => {
      await this.#lighten(chat);
      await this.library.write(file, JSON.stringify(chat));
    });
  }

  /** Change details other than messages. The chat keeps its place in lists sorted by time. */
  async mark(id, patch) {
    const file = this.#file(id);
    await this.#inTurn(id, async () => {
      const chat = this.open.get(id) ?? await readJson(file);
      Object.assign(chat, patch);
      await this.#lighten(chat);
      await this.library.write(file, JSON.stringify(chat));
      const now = this.open.get(id); // a task started meanwhile
      if (now && now !== chat) Object.assign(now, patch);
    });
  }

  /** The id shared by every chat in the same tree. */
  async sessionOf(id) {
    const chat = this.open.get(id) ?? (await this.#entries()).entries.find((e) => e.id === id);
    return chat?.tree ?? baseId(id);
  }

  /** Start a chat from another one, at one of its messages or at its end. */
  async branch(parentId, { title, message = -1, device, auto = false }) {
    const name = String(title).replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!name) throw new Error('A branch needs a name.');
    const parent = await this.load(parentId);
    const last = parent.messages.length - 1;
    const chat = Object.assign(this.create(device), {
      title: name,
      parent: parentId,
      tree: await this.sessionOf(parentId),
      from: { chat: parentId, message: message >= 0 ? Math.min(message, last) : last },
      pick: true, // Claude has not chosen the context items yet
    });
    chat.messages.push({ role: 'note', at: chat.created, content: `Branch of "${parent.title || 'New chat'}".${auto ? '' : ' With your first message, Assistttant picks the context items this chat needs.'}` });
    await this.save(chat);
    return chat;
  }

  /** The chats directly above and below a chat. */
  async family(id) {
    const live = (await this.#entries()).entries.filter((e) => !e.deleted);
    const me = live.find((e) => e.id === id);
    const name = (e) => ({ id: e.id, title: e.title, finished: Boolean(e.finished) });
    const parent = me?.parent && live.find((e) => e.id === me.parent);
    return { parent: parent ? name(parent) : null, branches: live.filter((e) => e.parent === id).map(name) };
  }

  /** Every chat with its place in the tree and the files that belong to it. */
  async tree() {
    const { entries } = await this.#entries();
    return entries.map((e) => ({
      id: e.id, title: e.title, updated: e.updated, parent: e.parent ?? null, finished: Boolean(e.finished), deleted: e.deleted ?? null,
      conflict: e.id.includes('(conflict'), files: this.#files(e.steps),
    }));
  }

  /** The files a chat was given, made or changed, as far as they still exist in the library. */
  #files(steps) {
    const rel = (p) => { try { return this.library.inside(p).rel; } catch { return ''; } };
    const isFile = (p) => Boolean(p) && Boolean(fs.statSync(path.join(this.library.root, p), { throwIfNoEntry: false })?.isFile());
    let found = new Set();
    const within = (f, p) => Boolean(p) && (f === p || f.startsWith(`${p}/`));
    for (const [kind, a, b] of steps) {
      if (kind === 'add') found.add(rel(a));
      if (kind === 'remove') { const gone = rel(a); found = new Set([...found].filter((f) => !within(f, gone))); }
      if (kind === 'move') { const from = rel(a); const to = rel(b); found = new Set([...found].map((f) => (within(f, from) ? to && to + f.slice(from.length) : f))); }
      if (kind === 'attach') {
        // The names are separated by commas, and a name can hold one itself.
        const parts = a.split(', ');
        for (let i = 0; i < parts.length;) {
          let to = i + 1;
          while (to <= parts.length && !isFile(rel(parts.slice(i, to).join(', ')))) to++;
          if (to > parts.length) to = i + 1;
          found.add(rel(parts.slice(i, to).join(', ')));
          i = to;
        }
      }
    }
    return [...found].filter(isFile).sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
  }

  /** This chat and every chat below it that passes the test. */
  #below(id, entries, test) {
    const ids = new Set([id]);
    for (const x of ids) for (const e of entries) if (e.parent === x && test(e)) ids.add(e.id); // a Set also visits what is added on the way
    return [...ids];
  }

  /**
   * Put a chat, with everything below it, under another chat, or on its own (parentId null).
   * Returns what is needed to undo it and to move the context items along, or null if it is already there.
   */
  async move(id, parentId) {
    const { entries } = await this.#entries();
    const live = (x) => entries.find((e) => e.id === x && !e.deleted);
    const me = live(id);
    if (!me || (parentId && !live(parentId))) throw new Error('That chat no longer exists.');
    const ids = this.#below(id, entries, () => true); // deleted branches too, in case they are restored
    if (parentId && ids.includes(parentId)) throw new Error('A chat cannot go under itself or one of its own branches.');
    if (ids.some((x) => this.open.has(x))) throw new Error('Wait until the task in this chat or its branches is finished.');
    if ((live(me.parent)?.id ?? null) === (parentId ?? null)) return null;
    const session = (e) => e.tree ?? baseId(e.id);
    const from = session(me);
    // On its own, it needs a new session unless nobody else is left in this one.
    const to = parentId ? session(live(parentId)) : entries.some((e) => !ids.includes(e.id) && session(e) === from) ? randomUUID() : from;
    const { parent, pick } = await this.load(id);
    for (const x of ids) await this.mark(x, x === id ? { tree: to, parent: parentId ?? undefined, pick: parentId ? true : undefined } : { tree: to });
    return { id, ids, from, to, parent, pick };
  }

  /** Undo a move. Branches made since then come along. Returns the chats that changed session. */
  async moveBack({ id, from, parent, pick }) {
    const { entries } = await this.#entries();
    if (!entries.some((e) => e.id === id)) throw new Error('That chat no longer exists.');
    const ids = this.#below(id, entries, () => true);
    if (ids.some((x) => this.open.has(x))) throw new Error('Wait until the task in this chat or its branches is finished.');
    for (const x of ids) await this.mark(x, x === id ? { tree: from, parent, pick } : { tree: from });
    return ids;
  }

  /**
   * Take a chat out of the tree, with its branches or alone; then they move up a level.
   * It stays in its file, marked, so it can be restored here or on another computer.
   */
  async discard(id, withBranches) {
    const { entries } = await this.#entries();
    const live = entries.filter((e) => !e.deleted);
    const ids = withBranches ? this.#below(id, live, () => true) : [id];
    if (ids.some((x) => this.open.has(x))) throw new Error('Stop the task before deleting this chat.');
    if (!withBranches) {
      const up = live.find((e) => e.id === id)?.parent;
      for (const e of live) if (e.parent === id) await this.mark(e.id, { parent: up });
    }
    const deleted = new Date().toISOString();
    for (const x of ids) await this.mark(x, { deleted });
    return ids;
  }

  /** A deleted chat and the branches that were deleted together with it. */
  async deletedWith(id) {
    const { entries } = await this.#entries();
    const when = entries.find((e) => e.id === id)?.deleted;
    if (!when) throw new Error('That chat is not deleted.');
    return this.#below(id, entries, (e) => e.deleted === when);
  }

  async restore(id) { for (const x of await this.deletedWith(id)) await this.mark(x, { deleted: undefined }); }

  /** Deleted chats whose time to be restored is over. */
  async expired(days = 30, now = Date.now()) {
    return (await this.#entries()).entries.filter((e) => e.deleted && now - Date.parse(e.deleted) > days * 86_400_000).map((e) => e.id);
  }

  /** Chats from before 0.3, which keep their pictures inside the chat file. */
  async heavy() { return (await this.#entries()).entries.filter((e) => e.heavy).map((e) => e.id); }

  /**
   * Move the pictures of an older chat out of its file. The old file goes to the library's
   * history first. Nothing else changes, so two computers that both do this write the same file.
   */
  async convert(id) {
    const file = this.#file(id);
    this.converting.add(id); // before the first await: keeps sync away from this chat
    try {
      return await this.#inTurn(id, async () => {
        const before = await fsp.readFile(file, 'utf8');
        const chat = JSON.parse(before);
        await this.#lighten(chat);
        const after = JSON.stringify(chat);
        if (after.length >= before.length) return false;
        await this.library.backup(file);
        await this.library.write(file, after);
        return true;
      });
    } finally {
      this.converting.delete(id);
    }
  }

  async list() {
    const live = (await this.#entries()).entries.filter((e) => !e.deleted);
    return live
      .map(({ id, title, created, updated, device, parent, finished }) => ({
        id, title, created, updated, device, running: this.open.has(id), conflict: id.includes('(conflict'),
        parent: live.some((e) => e.id === parent) ? parent : null, finished: Boolean(finished), branches: this.#below(id, live, () => true).length - 1,
      }))
      .sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
  }

  /**
   * Messages that contain every word of the query, newest first. `only` limits it to one chat,
   * `tools` also looks through tool calls and results.
   */
  async search(query, { only = '', tools = false, limit = 40 } = {}) {
    const words = fold(query).split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const longest = words.reduce((a, b) => (b.length > a.length ? b : a));
    const hits = [];
    const { entries } = await this.#entries();
    for (const e of entries.sort((a, b) => String(b.updated).localeCompare(String(a.updated)))) {
      if (only ? e.id !== only : e.deleted) continue;
      const lines = tools ? linesOf((await this.load(e.id)).messages, true) : e.lines;
      let left = only ? limit : 8; // one long chat must not hide the others
      for (let k = lines.length - 1; k >= 0 && left && hits.length < limit; k--) {
        const { i, who, text } = lines[k];
        const folded = fold(text);
        if (!words.every((w) => folded.includes(w))) continue;
        const at = folded.indexOf(longest);
        const from = Math.max(0, at - 16); // the list has room for little more than the match
        const part = text.slice(from, at + 150).replace(/[*`#]+/g, '').replace(/\s+/g, ' ').trim();
        hits.push({ chat: e.id, title: e.title, updated: e.updated, i, who, text: `${from ? '...' : ''}${part}${at + 150 < text.length ? '...' : ''}` });
        left--;
      }
    }
    return hits;
  }

  /** Part of a saved chat, for the assistant to read. */
  async read(id, from, count) {
    const { title, messages } = await this.load(id);
    const lines = linesOf(messages, true).filter((l) => l.i >= from && l.i < from + count);
    const max = count === 1 ? 24_000 : 1500;
    return { title, total: messages.length, lines: lines.map((l) => ({ ...l, text: l.text.length > max ? `${l.text.slice(0, max)} [cut]` : l.text })) };
  }

  /** What the list needs to know about each chat, read again only when its file changed. */
  async #entries() {
    const entries = [];
    let unreadable = false;
    for (const name of await fsp.readdir(this.dir)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const id = name.slice(0, -5);
      const stat = await fsp.stat(path.join(this.dir, name)).catch(() => null);
      if (!stat) continue;
      let entry = this.index.get(id);
      if (!entry || entry.mtime !== stat.mtimeMs) {
        const chat = await readJson(path.join(this.dir, name)).catch(() => null);
        if (!chat) { unreadable = true; continue; }
        const images = chatImages(chat);
        entry = {
          id, mtime: stat.mtimeMs, title: chat.title || 'New chat', created: chat.created, updated: chat.updated, device: chat.device,
          parent: chat.parent, tree: chat.tree, finished: chat.finished, deleted: chat.deleted, steps: fileSteps(chat.messages ?? []),
          lines: linesOf(chat.messages ?? []), heavy: images.some(isInline), pictures: new Set(images.map((b) => b.source?.file).filter(Boolean)),
        };
        this.index.set(id, entry);
      }
      entries.push(entry);
    }
    return { entries, unreadable };
  }

  /** Returns a test for library paths: is this picture still shown by a chat, other than those in `except` (paths)? */
  async pictureUse(except = new Set()) {
    const { entries, unreadable } = await this.#entries();
    if (unreadable) return () => true; // that chat may need any of them
    const used = new Set(entries.filter((e) => !except.has(`${INTERNAL}/chats/${e.id}.json`)).flatMap((e) => [...e.pictures]));
    return (rel) => used.has(rel.slice(PICTURES.length));
  }

  async rename(id, title) {
    const name = title.trim().slice(0, 80);
    if (name) await this.mark(id, { title: name });
  }

  async remove(id) {
    if (this.open.has(id)) throw new Error('Stop the task before deleting this chat.');
    const file = this.#file(id);
    await this.#inTurn(id, async () => {
      const chat = await readJson(file).catch(() => null);
      await fsp.rm(file, { force: true });
      this.index.delete(id);
      if (this.open.size || this.converting.size) return; // another chat may be about to show the same picture
      const inUse = await this.pictureUse();
      const names = new Set(chatImages(chat ?? {}).map((b) => b.source?.file).filter((name) => PICTURE.test(name)));
      for (const name of names) if (!inUse(PICTURES + name)) await fsp.rm(this.picturePath(name), { force: true });
    });
  }

  isBusy(rel) {
    const id = /^\.assistttant\/chats\/(.+)\.json$/.exec(rel)?.[1];
    return Boolean(id && (this.open.has(id) || this.converting.has(id)));
  }
}

/** One small file per reminder, so devices never overwrite each other's list. */
export class Reminders {
  constructor(library) {
    this.dir = path.join(library.root, INTERNAL, 'reminders');
    fs.mkdirSync(this.dir, { recursive: true });
  }
  async list() {
    const out = [];
    for (const name of await fsp.readdir(this.dir)) {
      if (!/^[0-9a-f]{8}\.json$/.test(name)) continue;
      const r = await readJson(path.join(this.dir, name)).catch(() => null);
      if (r) out.push({ ...r, id: name.slice(0, -5) });
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }
  async add(text, at) {
    const when = new Date(at);
    if (Number.isNaN(when.getTime())) throw new Error(`Not a valid date and time: ${at}`);
    if (when.getTime() < Date.now()) throw new Error(`That time has already passed. It is now ${new Date().toString()}`);
    const id = randomUUID().slice(0, 8);
    const reminder = { text, at: when.toISOString() };
    await fsp.writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(reminder));
    return { id, ...reminder };
  }
  async remove(id) {
    if (!/^[0-9a-f]{8}$/.test(id)) return false;
    try { await fsp.unlink(path.join(this.dir, `${id}.json`)); return true; } catch { return false; }
  }
}
