import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { baseId } from './chats.js';
import { INTERNAL } from './library.js';

const DIR = `${INTERNAL}/context`;
const FILE = /^[0-9a-f]{8}( \([\w -]+\))?\.json$/; // the second form is a copy kept by a sync conflict

/**
 * Context items: short notes with the lasting facts and decisions of a session
 * (a tree of chats). An item is stored once, in its own small file, and names the
 * chats that use it, so a change reaches all of them and two computers can add
 * items without a conflict.
 */
export class ContextItems {
  /** `sessionOf` tells which session a chat belongs to. */
  constructor(library, sessionOf = async (chatId) => baseId(chatId)) {
    this.library = library;
    this.sessionOf = sessionOf;
    this.dir = path.join(library.root, ...DIR.split('/'));
    fs.mkdirSync(this.dir, { recursive: true });
    this.cache = new Map();
  }

  #file(id) {
    if (!FILE.test(`${id}.json`)) throw new Error('Invalid context item');
    return path.join(this.dir, `${id}.json`);
  }

  async #all() {
    const items = [];
    for (const name of await fsp.readdir(this.dir)) {
      if (!FILE.test(name)) continue;
      const file = path.join(this.dir, name);
      const stat = await fsp.stat(file).catch(() => null);
      if (!stat) continue;
      let hit = this.cache.get(name);
      if (hit?.mtime !== stat.mtimeMs) {
        const item = await fsp.readFile(file, 'utf8').then(JSON.parse).catch(() => null);
        if (!item) continue;
        hit = { mtime: stat.mtimeMs, item: { ...item, id: name.slice(0, -5) } };
        this.cache.set(name, hit);
      }
      items.push({ ...hit.item, chats: [...hit.item.chats] });
    }
    return items;
  }

  async #write({ id, ...item }) { await this.library.write(this.#file(id), JSON.stringify(item, null, 1)); }

  /** Every item of a session, by number. */
  async session(session) {
    const items = (await this.#all()).filter((i) => i.session === session)
      .sort((a, b) => a.n - b.n || a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
    // Two computers can give out the same number while apart. The later item gets the next free one, on both.
    const taken = new Set();
    let top = Math.max(0, ...items.map((i) => i.n));
    for (const item of items) {
      if (taken.has(item.n)) { item.n = ++top; await this.#write(item); }
      taken.add(item.n);
    }
    return items.sort((a, b) => a.n - b.n);
  }

  /** The items one chat uses. */
  async list(chatId) {
    const id = baseId(chatId);
    return (await this.session(await this.sessionOf(chatId))).filter((i) => i.chats.includes(id));
  }

  /** The items of its session that a chat does not use. */
  async others(chatId) {
    const id = baseId(chatId);
    return (await this.session(await this.sessionOf(chatId))).filter((i) => !i.chats.includes(id));
  }

  async #give(item, chatIds) {
    const undo = { path: `${DIR}/${item.id}.json`, backup: await this.library.backup(this.#file(item.id)) };
    item.chats = [...new Set([...item.chats, ...chatIds.map(baseId)])];
    await this.#write(item);
    return undo;
  }

  /** Let a chat use more items of its session, by number. */
  async use(chatId, numbers) {
    const items = await this.session(await this.sessionOf(chatId));
    const missing = numbers.filter((n) => !items.some((i) => i.n === n));
    if (missing.length) throw new Error(`This session has no item ${missing.map((n) => `#${n}`).join(', ')}.`);
    const chosen = items.filter((i) => numbers.includes(i.n));
    for (const item of chosen) await this.#give(item, [chatId]);
    return chosen;
  }

  /** Let a chat use these items, wherever it is in the tree right now. */
  async adopt(chatId, items) { for (const item of items) await this.#give(item, [chatId]); }

  /** Give an item of one chat to other chats of the same session. */
  async share(chatId, id, chatIds) {
    const session = await this.sessionOf(chatId);
    for (const other of chatIds) if (await this.sessionOf(other) !== session) throw new Error('That chat belongs to another session.');
    const item = (await this.list(chatId)).find((i) => i.id === id);
    if (!item) throw new Error('That context item no longer exists.');
    return { item, undo: await this.#give(item, chatIds) };
  }

  /**
   * Chats moved from one session to another: the items they use come along. An item that
   * chats staying behind also use is copied, and the two then change independently.
   * Numbers that are taken there change. Moving back restores them, and joins a copy
   * with its original if they still say the same.
   */
  async transfer(chatIds, from, to) {
    if (from === to) return;
    const moving = new Set(chatIds.map(baseId));
    const there = await this.session(to);
    const taken = new Set(there.map((i) => i.n));
    const origin = (i) => i.copyOf ?? i.id;
    const wish = (i) => i.nums?.[to] ?? i.n;
    // Items whose number is free go first, so no other item takes it.
    const order = (await this.session(from)).sort((a, b) => Number(taken.has(wish(a))) - Number(taken.has(wish(b))) || a.n - b.n);
    for (const item of order) {
      const users = item.chats.filter((c) => moving.has(c));
      if (!users.length) continue;
      const rest = item.chats.filter((c) => !moving.has(c));
      const twin = there.find((i) => origin(i) === origin(item) && i.title === item.title && i.text === item.text);
      if (twin) {
        await this.#give(twin, users);
      } else {
        const n = taken.has(wish(item)) ? Math.max(...taken) + 1 : wish(item);
        taken.add(n);
        await this.#write({
          ...item, session: to, n, chats: users, nums: { ...item.nums, [from]: item.n },
          ...(rest.length && { id: randomUUID().slice(0, 8), copyOf: origin(item) }),
        });
      }
      if (rest.length) await this.#write({ ...item, chats: rest });
      else if (twin) await fsp.rm(this.#file(item.id), { force: true });
    }
  }

  /** Keep the result of a finished branch, for it and its parent. Finishing again updates the same item. */
  async result(chatId, parentId, { id = '', title, text }) {
    const known = (await this.list(chatId)).some((i) => i.id === id);
    const { item } = await this.save(chatId, { id: known ? id : '', title, text });
    return (await this.share(chatId, item.id, [parentId])).item;
  }

  /** Create an item, or change the one with this id. Returns it with what is needed to undo. */
  async save(chatId, { id = '', title, text }) {
    const chat = baseId(chatId);
    const clean = { title: title.replace(/\s+/g, ' ').trim().slice(0, 80), text: text.trim().slice(0, 4000) };
    if (!clean.title) throw new Error('A context item needs a title.');
    const session = await this.sessionOf(chatId);
    const items = await this.session(session);
    const old = id ? items.find((i) => i.id === id) : null;
    if (id && !old) throw new Error('That context item no longer exists.');
    const now = new Date().toISOString();
    const item = old
      ? { ...old, ...clean, updated: now }
      : { id: randomUUID().slice(0, 8), n: Math.max(0, ...items.map((i) => i.n)) + 1, session, chats: [chat], ...clean, created: now, updated: now };
    const backup = await this.library.backup(this.#file(item.id));
    await this.#write(item);
    return { item, undo: { path: `${DIR}/${item.id}.json`, backup } };
  }

  /** Take an item off a chat. It is deleted once no chat uses it. */
  async remove(chatId, id) {
    const chat = baseId(chatId);
    const item = (await this.session(await this.sessionOf(chatId))).find((i) => i.id === id);
    if (!item) throw new Error('That context item no longer exists.');
    const backup = await this.library.backup(this.#file(id));
    item.chats = item.chats.filter((c) => c !== chat);
    if (item.chats.length) await this.#write(item);
    else await fsp.rm(this.#file(id), { force: true });
    return { item, undo: { path: `${DIR}/${id}.json`, backup } };
  }

  /** A chat was deleted: its items go too, unless another chat uses them. */
  async forget(chatId) {
    if (baseId(chatId) !== chatId) return; // the original chat still uses them
    for (const item of await this.list(chatId)) await this.remove(chatId, item.id);
  }
}

export const describeItem = (i) => `#${i.n} ${i.title}: ${i.text}`;
