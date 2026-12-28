import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isPicture } from './chats.js';

const SKIP_NAMES = new Set(['node_modules', '.git', '.DS_Store', 'Thumbs.db', 'desktop.ini']);
const MAX_BYTES = 200 * 1024 * 1024;
const md5 = (buf) => createHash('md5').update(buf).digest('hex');

export function ignored(name) {
  return SKIP_NAMES.has(name) || name.endsWith('.assistttant-tmp') || name.startsWith('~$');
}

/** Reject remote names that could escape the library or that this system cannot store. */
export function badPath(rel, platform = process.platform) {
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))) return 'unsafe name';
  if (platform === 'win32') {
    for (const p of parts) {
      if (/[<>:"|?*\u0001-\u001f]/.test(p) || /[. ]$/.test(p)) return 'name not allowed on Windows';
      if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)) return 'name reserved on Windows';
    }
  }
  return '';
}

/** List files under root with MD5 hashes; unchanged files reuse the cached hash. */
export async function scan(root, cache = {}) {
  const files = new Map();
  const skipped = [];
  const nextCache = {};
  const queue = [''];
  while (queue.length) {
    const dir = queue.shift();
    for (const d of await fsp.readdir(path.join(root, dir), { withFileTypes: true })) {
      if (ignored(d.name)) continue;
      const rel = dir ? `${dir}/${d.name}` : d.name;
      if (d.isDirectory()) { queue.push(rel); continue; }
      if (!d.isFile()) continue; // symlinks and devices never sync
      const abs = path.join(root, rel);
      try {
        const stat = await fsp.stat(abs);
        if (stat.size > MAX_BYTES) { skipped.push({ path: rel, reason: 'larger than 200 MB' }); continue; }
        const old = cache[rel];
        const hash = old && old.size === stat.size && old.mtime === stat.mtimeMs ? old.hash : md5(await fsp.readFile(abs));
        nextCache[rel] = { size: stat.size, mtime: stat.mtimeMs, hash };
        files.set(rel, { hash, size: stat.size });
      } catch (err) {
        // A file locked by another program must not look deleted.
        skipped.push({ path: rel, reason: err.code || err.message });
      }
    }
  }
  return { files, skipped, cache: nextCache };
}

async function writeAtomic(abs, buf) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = path.join(path.dirname(abs), `.${randomUUID().slice(0, 8)}.assistttant-tmp`);
  await fsp.writeFile(tmp, buf);
  try {
    await fsp.rename(tmp, abs);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}

/** Sync target that is just another folder: a USB drive, NAS share, Syncthing or OneDrive folder. */
export class FolderBackend {
  constructor(dir) { this.dir = dir; this.id = `folder:${dir}`; this.cache = {}; }
  async list() {
    if (!fs.existsSync(this.dir)) throw new Error(`Sync folder is not available: ${this.dir}`);
    const { files, skipped, cache } = await scan(this.dir, this.cache);
    this.cache = cache;
    return { files, skipped };
  }
  async #current(rel) {
    try { return md5(await fsp.readFile(path.join(this.dir, rel))); } catch (err) {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    }
  }
  async read(rel) { return fsp.readFile(path.join(this.dir, rel)); }
  async write(rel, buf, entry) {
    if ((await this.#current(rel)) !== entry?.hash) return false;
    await writeAtomic(path.join(this.dir, rel), buf);
    return true;
  }
  async remove(rel, entry) {
    if ((await this.#current(rel)) !== entry.hash) return false;
    await fsp.rm(path.join(this.dir, rel), { force: true });
    return true;
  }
}

/** Decide what to do with one path from its local, remote and last-synced hashes. */
export function decide(local, remote, base) {
  if (local === remote) return local === undefined ? 'forget' : 'same';
  if (local === base) return remote === undefined ? 'delete-local' : 'download';
  if (remote === base) return local === undefined ? 'delete-remote' : 'upload';
  if (local === undefined) return 'download'; // deleted here, edited there: the edit wins
  if (remote === undefined) return 'upload';
  return 'conflict';
}

export function conflictName(rel, device, when = new Date()) {
  const ext = path.posix.extname(rel);
  const stem = rel.slice(0, rel.length - ext.length);
  const stamp = when.toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const dev = device.replace(/[^\w-]+/g, '-').slice(0, 30) || 'device';
  return `${stem} (conflict ${dev} ${stamp}-${randomUUID().slice(0, 4)})${ext}`;
}

/**
 * Three-way sync between the library and a backend. Each file is compared with
 * the version both sides last agreed on, so edits and deletions travel both
 * ways and simultaneous edits keep both copies.
 */
export class SyncEngine {
  /** pictureUse(chats that are going away) -> (path) => is a chat here still showing this picture? */
  constructor({ library, stateFile, device, isBusy = (_rel) => false, pictureUse = async (_leaving) => (_rel) => true, platform = process.platform }) {
    this.library = library;
    this.stateFile = stateFile;
    this.device = device;
    this.isBusy = isBusy;
    this.pictureUse = pictureUse;
    this.platform = platform;
    this.running = null;
  }

  #load(backendId) {
    try {
      const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (state.backendId === backendId && state.root === this.library.root) return state;
    } catch { /* first sync */ }
    return { backendId, root: this.library.root, base: {}, cache: {} };
  }

  async #save(state) {
    await fsp.mkdir(path.dirname(this.stateFile), { recursive: true });
    await writeAtomic(this.stateFile, JSON.stringify(state));
  }

  /** Runs one pass. Concurrent calls share the pass already in progress. */
  sync(backend, options = {}) {
    this.running ??= this.#pass(backend, options).finally(() => { this.running = null; });
    return this.running;
  }

  async #pass(backend, { allowMassDelete = false, onProgress = (_done, _total) => {} }) {
    const state = this.#load(backend.id);
    const { root } = this.library;
    // An unmounted or removed library must never be read as "everything was deleted".
    if (!fs.existsSync(path.join(root, '.assistttant'))) throw new Error(`Library folder is missing: ${root}`);
    const remote = await backend.list();
    const local = await scan(root, state.cache);
    state.cache = local.cache;

    const problems = [...local.skipped, ...(remote.skipped ?? [])];
    const untouchable = new Set(problems.map((p) => p.path));
    for (const rel of remote.files.keys()) {
      const reason = badPath(rel, this.platform);
      if (reason) { problems.push({ path: rel, reason }); untouchable.add(rel); }
    }
    if (this.platform === 'win32' || this.platform === 'darwin') {
      const seen = new Map();
      for (const rel of [...local.files.keys(), ...remote.files.keys()]) {
        const key = rel.toLowerCase();
        const first = seen.get(key) ?? rel;
        seen.set(key, first);
        if (first !== rel && !untouchable.has(rel)) {
          problems.push({ path: rel, reason: `differs from "${first}" only by upper/lower case` });
          untouchable.add(rel);
        }
      }
    }

    const plan = [];
    const paths = new Set([...local.files.keys(), ...remote.files.keys(), ...Object.keys(state.base)]);
    for (const rel of paths) {
      if (untouchable.has(rel) || this.isBusy(rel)) continue;
      const action = decide(local.files.get(rel)?.hash, remote.files.get(rel)?.hash, state.base[rel]);
      if (action === 'same') state.base[rel] = local.files.get(rel).hash;
      else if (action === 'forget') delete state.base[rel];
      else plan.push({ rel, action });
    }

    // Chats share pictures. One that a chat here still shows is put back instead of deleted.
    const pictures = plan.filter((p) => p.action.startsWith('delete') && isPicture(p.rel));
    if (pictures.length) {
      const inUse = await this.pictureUse(new Set(plan.filter((p) => p.action === 'delete-local').map((p) => p.rel)));
      for (const p of pictures) if (inUse(p.rel)) p.action = p.action === 'delete-local' ? 'upload' : 'download';
    }

    // The pictures still to be deleted belong to no chat, so deleting one long chat is not a mass deletion.
    const deletions = plan.filter((p) => p.action.startsWith('delete') && !isPicture(p.rel)).length;
    const known = Object.keys(state.base).filter((rel) => !isPicture(rel)).length;
    if (!allowMassDelete && deletions > 10 && deletions > known / 2) {
      await this.#save(state);
      return { blocked: 'mass-delete', deletions, problems, uploaded: 0, downloaded: 0, deleted: 0, conflicts: [], changedLocally: [] };
    }

    const result = { uploaded: 0, downloaded: 0, deleted: 0, conflicts: [], changedLocally: [], problems };
    const work = plan.slice();
    let done = 0;
    const worker = async () => {
      for (let item = work.shift(); item; item = work.shift()) {
        try {
          await this.#apply(item, { state, local, remote, backend, result });
        } catch (err) {
          if (err.fatal) { work.length = 0; throw err; }
          problems.push({ path: item.rel, reason: err.message });
        }
        onProgress(++done, plan.length);
      }
    };
    try {
      const settled = await Promise.allSettled(Array.from({ length: 4 }, worker));
      const failed = settled.find((s) => s.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      await this.#save(state); // keep what succeeded even if the connection dropped
    }
    return result;
  }

  async #hashNow(abs) {
    try { return md5(await fsp.readFile(abs)); } catch (err) {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    }
  }

  async #apply({ rel, action }, { state, local, remote, backend, result }) {
    const abs = path.join(this.library.root, rel);
    const l = local.files.get(rel);
    const r = remote.files.get(rel);
    // Anything that changed since the scan waits for the next pass.
    if ((await this.#hashNow(abs)) !== l?.hash || this.isBusy(rel)) return;

    if (action === 'upload') {
      if (!(await backend.write(rel, await fsp.readFile(abs), r))) return;
      state.base[rel] = l.hash;
      result.uploaded++;
    } else if (action === 'delete-remote') {
      if (!(await backend.remove(rel, r))) return;
      delete state.base[rel];
      result.deleted++;
    } else if (action === 'delete-local') {
      await this.library.backup(abs);
      await fsp.rm(abs, { force: true });
      delete state.base[rel];
      result.deleted++;
      result.changedLocally.push(rel);
    } else {
      const buf = await backend.read(rel, r);
      if (md5(buf) !== r.hash) return; // replaced or cut off mid-download
      if ((await this.#hashNow(abs)) !== l?.hash || this.isBusy(rel)) return;
      if (action === 'conflict') {
        const copy = conflictName(rel, this.device);
        await fsp.copyFile(abs, path.join(this.library.root, copy));
        result.conflicts.push(copy);
        result.changedLocally.push(copy);
      } else if (l) {
        await this.library.backup(abs);
      }
      await writeAtomic(abs, buf);
      state.base[rel] = r.hash;
      result.downloaded++;
      result.changedLocally.push(rel);
    }
  }
}
