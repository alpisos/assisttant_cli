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

/**
 * One JSON file per chat inside the library, so chats sync like any other file.
 * Pictures are separate files named after their content, so the same picture is
 * stored and synced once and a chat file stays small however many it shows.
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
    const { entries } = await this.#entries();
    return entries
      .map(({ id, title, updated, device }) => ({ id, title, updated, device, running: this.open.has(id), conflict: id.includes('(conflict') }))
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
      if (only && e.id !== only) continue;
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
          id, mtime: stat.mtimeMs, title: chat.title || 'New chat', updated: chat.updated, device: chat.device,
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
    const chat = await this.load(id);
    chat.title = title.trim().slice(0, 80) || chat.title;
    await this.save(chat);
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
