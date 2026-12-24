import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { INTERNAL } from './library.js';

const ID = /^[\w ().-]{1,160}$/;

async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, 'utf8'));
}

/** One JSON file per chat inside the library, so chats sync like any other file. */
export class ChatStore {
  constructor(library) {
    this.library = library;
    this.dir = path.join(library.root, INTERNAL, 'chats');
    fs.mkdirSync(this.dir, { recursive: true });
    this.index = new Map();
    this.open = new Map(); // chats with a task running: memory is newer than disk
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
    chat.updated = new Date().toISOString();
    await this.library.write(this.#file(chat.id), JSON.stringify(chat));
  }

  async list() {
    const out = [];
    for (const name of await fsp.readdir(this.dir)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const id = name.slice(0, -5);
      const stat = await fsp.stat(path.join(this.dir, name)).catch(() => null);
      if (!stat) continue;
      let entry = this.index.get(id);
      if (!entry || entry.mtime !== stat.mtimeMs) {
        const chat = await readJson(path.join(this.dir, name)).catch(() => null);
        if (!chat) continue;
        entry = { id, mtime: stat.mtimeMs, title: chat.title || 'New chat', updated: chat.updated, device: chat.device };
        this.index.set(id, entry);
      }
      out.push({ ...entry, running: this.open.has(id), conflict: id.includes('(conflict') });
    }
    return out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
  }

  async rename(id, title) {
    const chat = await this.load(id);
    chat.title = title.trim().slice(0, 80) || chat.title;
    await this.save(chat);
  }

  async remove(id) {
    if (this.open.has(id)) throw new Error('Stop the task before deleting this chat.');
    await fsp.rm(this.#file(id), { force: true });
    this.index.delete(id);
  }

  isBusy(rel) {
    const m = /^\.assistttant\/chats\/(.+)\.json$/.exec(rel);
    return Boolean(m && this.open.has(m[1]));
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
