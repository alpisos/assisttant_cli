import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const INTERNAL = '.assistttant';
const SKIP_DIRS = new Set(['node_modules', '.git']);
const HISTORY_DAYS = 30;

const KINDS = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico'],
  audio: ['mp3', 'wav', 'ogg', 'flac', 'm4a'],
  video: ['mp4', 'webm', 'mov', 'mkv'],
  link: ['url'],
  pdf: ['pdf'],
  note: ['md', 'markdown', 'txt'],
  web: ['html', 'htm'],
};
const TEXT_EXT = new Set(
  ('md markdown txt json js mjs cjs ts tsx jsx css html htm xml yml yaml toml ini conf cfg csv tsv log py rb go rs java ' +
    'kt c h cpp hpp cs php sh bash ps1 bat sql r lua swift dart vue svelte tex url env gitignore svg').split(' '),
);

export const extOf = (p) => path.extname(p).slice(1).toLowerCase();
export function kindOf(p) {
  const ext = extOf(p);
  for (const [kind, list] of Object.entries(KINDS)) if (list.includes(ext)) return kind;
  return TEXT_EXT.has(ext) ? 'code' : 'file';
}

/** Turn arbitrary text into a file name that is valid on both Windows and Linux. */
export function safeName(text, fallback = 'untitled') {
  let name = String(text)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
    .replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `_${name}`;
  return name || fallback;
}

export function looksBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

export class Library {
  /**
   * @param {string} root absolute library folder
   * @param {string} historyDir device-local folder holding earlier versions of changed files
   */
  constructor(root, historyDir) {
    this.root = path.resolve(root);
    this.historyDir = historyDir;
    fs.mkdirSync(path.join(this.root, INTERNAL), { recursive: true });
    this.realRoot = fs.realpathSync(this.root);
  }

  /** Resolve a library-relative or absolute path. `inside` follows symlinks. */
  resolve(p) {
    if (typeof p !== 'string' || p.includes('\0')) throw new Error('Invalid path');
    const abs = path.resolve(this.root, p || '.');
    // The file may not exist yet, so canonicalise its nearest existing ancestor.
    let probe = abs;
    let rest = '';
    let real;
    for (;;) {
      try { real = fs.realpathSync(probe); break; } catch (err) {
        const up = path.dirname(probe);
        if (up === probe) throw err;
        rest = path.join(path.basename(probe), rest);
        probe = up;
      }
    }
    const rel = path.relative(this.realRoot, path.join(real, rest));
    const inside = rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    const relPath = inside ? rel.split(path.sep).join('/') : '';
    return { abs, inside, rel: relPath, internal: inside && relPath.split('/')[0].toLowerCase() === INTERNAL };
  }

  /** Resolve a path that must be a normal file location inside the library. */
  inside(p) {
    const r = this.resolve(p);
    if (!r.inside || r.internal) throw new Error(`Not a library path: ${p}`);
    return r;
  }

  async list(p = '') {
    const { abs, rel } = this.inside(p);
    const out = [];
    for (const d of await fsp.readdir(abs, { withFileTypes: true })) {
      if (!rel && d.name === INTERNAL) continue;
      if (!d.isFile() && !d.isDirectory()) continue;
      const stat = await fsp.stat(path.join(abs, d.name)).catch(() => null);
      if (!stat) continue;
      out.push({
        name: d.name,
        path: rel ? `${rel}/${d.name}` : d.name,
        dir: d.isDirectory(),
        kind: d.isDirectory() ? 'folder' : kindOf(d.name),
        size: stat.size,
        mtime: stat.mtimeMs,
      });
    }
    return out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  /** Every file in the library, newest first. */
  async walk(p = '', limit = 5000) {
    const out = [];
    const queue = [this.inside(p).rel];
    while (queue.length && out.length < limit) {
      for (const item of await this.list(queue.shift())) {
        if (item.dir) { if (!SKIP_DIRS.has(item.name)) queue.push(item.path); } else out.push(item);
      }
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  async search(query, limit = 100) {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const hits = [];
    for (const file of await this.walk()) {
      if (hits.length >= limit) break;
      const named = file.path.toLowerCase().includes(q);
      let line = '';
      let lineNo = 0;
      if (['note', 'code', 'link', 'web'].includes(file.kind) && file.size < 2_000_000) {
        const text = await fsp.readFile(path.join(this.root, file.path), 'utf8').catch(() => '');
        const at = text.toLowerCase().indexOf(q);
        if (at >= 0) {
          lineNo = text.slice(0, at).split('\n').length;
          line = text.split('\n')[lineNo - 1]?.trim().slice(0, 200) ?? '';
        }
      }
      if (named || lineNo) hits.push({ ...file, line, lineNo });
    }
    return hits;
  }

  /** Save the current version so a change can be undone. Returns null if there is no file yet. */
  async backup(abs) {
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat?.isFile()) return null;
    const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    await fsp.mkdir(this.historyDir, { recursive: true });
    await fsp.copyFile(abs, path.join(this.historyDir, id));
    return id;
  }

  async restore(abs, id) {
    if (!/^\d+-[0-9a-f]{8}$/.test(id)) throw new Error('Invalid backup id');
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.copyFile(path.join(this.historyDir, id), abs);
  }

  async pruneHistory(now = Date.now()) {
    for (const name of await fsp.readdir(this.historyDir).catch(() => [])) {
      if (now - Number(name.split('-')[0]) > HISTORY_DAYS * 86_400_000) {
        await fsp.rm(path.join(this.historyDir, name), { force: true });
      }
    }
  }

  async write(abs, data) {
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${randomUUID().slice(0, 8)}.assistttant-tmp`);
    try {
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, abs);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
  }

  /** A path in `folder` that is not taken yet: "a.png", then "a (2).png". */
  freePath(folder, name) {
    const ext = path.extname(name);
    const stem = path.basename(name, ext);
    for (let n = 1; ; n++) {
      const rel = path.posix.join(folder || '.', n === 1 ? name : `${stem} (${n})${ext}`);
      const r = this.inside(rel);
      if (!fs.existsSync(r.abs)) return r;
    }
  }

  async saveLink({ url, title, note = '', folder = 'Links' }) {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only web links can be saved');
    const clean = (s) => String(s).replace(/[\r\n]+/g, ' ').trim();
    const target = this.freePath(folder, `${safeName(title || parsed.hostname + parsed.pathname)}.url`);
    const body = `[InternetShortcut]\r\nURL=${parsed.href}\r\n[Assistttant]\r\nTitle=${clean(title || parsed.hostname)}\r\nNote=${clean(note)}\r\nSaved=${new Date().toISOString()}\r\n`;
    await this.write(target.abs, body);
    return target.rel;
  }

  async addFiles(paths, folder = 'Inbox') {
    const added = [];
    for (const src of paths) {
      const target = this.freePath(folder, safeName(path.basename(src)));
      await fsp.mkdir(path.dirname(target.abs), { recursive: true });
      await fsp.cp(src, target.abs, { recursive: true, errorOnExist: true, force: false });
      added.push(target.rel);
    }
    return added;
  }
}
