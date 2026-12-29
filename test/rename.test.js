import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { moveLibrary, moveSettings, NAME, OLD_NAME } from '../src/main/rename.js';
import { Library } from '../src/main/library.js';
import { FolderBackend, SyncEngine } from '../src/main/sync.js';

const put = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data)); };
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function home(libraryPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistttant-cli-rename-'));
  const h = { dir, old: path.join(dir, '.config', OLD_NAME), data: path.join(dir, '.config', NAME), oldLib: path.join(dir, OLD_NAME), lib: path.join(dir, NAME) };
  put(path.join(h.old, 'settings.json'), { theme: 'x', libraryPath: libraryPath ?? h.oldLib });
  put(path.join(h.old, 'secrets.json'), { a: 'b' });
  put(path.join(h.oldLib, 'Note.md'), 'hello');
  put(path.join(h.oldLib, '.assistttant', 'chats', '1.json'), '{}');
  return h;
}

test('settings, library, sync state and Claude conversations move to the corrected name', async () => {
  const h = home();
  const shared = path.join(h.dir, 'shared');
  fs.mkdirSync(shared);
  const engine = (root, data) => new SyncEngine({ library: new Library(root, path.join(data, 'history')), stateFile: path.join(data, 'sync-state.json'), device: 'd' });
  await engine(h.oldLib, h.old).sync(new FolderBackend(shared));
  const slug = (p) => path.join(h.dir, '.claude', 'projects', p.replace(/[^a-zA-Z0-9]/g, '-'));
  put(path.join(slug(h.oldLib), 's.jsonl'), 'talk');

  assert.equal(moveSettings(h.data), 'moved');
  assert.equal(moveLibrary(h.data, { home: h.dir }), true);
  assert.ok(!fs.existsSync(h.old) && !fs.existsSync(h.oldLib) && !fs.existsSync(slug(h.oldLib)));
  assert.deepEqual(json(path.join(h.data, 'settings.json')), { theme: 'x', libraryPath: h.lib });
  assert.equal(fs.readFileSync(path.join(slug(h.lib), 's.jsonl'), 'utf8'), 'talk');

  // A file deleted here right after the move must be deleted there too, not come back.
  fs.rmSync(path.join(h.lib, 'Note.md'));
  const r = await engine(h.lib, h.data).sync(new FolderBackend(shared));
  assert.equal(r.conflicts.length, 0);
  assert.ok(!fs.existsSync(path.join(h.lib, 'Note.md')) && !fs.existsSync(path.join(shared, 'Note.md')));

  assert.equal(moveSettings(h.data), '');
  assert.equal(moveLibrary(h.data, { home: h.dir }), false);
});

test('an interrupted move is finished at the next start', () => {
  const h = home();
  moveSettings(h.data);
  fs.renameSync(h.oldLib, h.lib);
  assert.equal(moveLibrary(h.data, { home: h.dir }), true);
  assert.equal(json(path.join(h.data, 'settings.json')).libraryPath, h.lib);
  assert.equal(fs.readFileSync(path.join(h.lib, 'Note.md'), 'utf8'), 'hello');
});

test('nothing moves while the older version is open, or over existing data', { skip: process.platform === 'win32' }, () => {
  const h = home();
  const lock = path.join(h.old, 'SingletonLock');
  fs.symlinkSync(`${os.hostname()}-${process.pid}`, lock);
  assert.equal(moveSettings(h.data), 'open');
  assert.ok(fs.existsSync(path.join(h.old, 'settings.json')));
  fs.rmSync(lock);
  fs.symlinkSync(`${os.hostname()}-4194999`, lock); // left behind by a crash
  put(path.join(h.data, 'settings.json'), { theme: 'new' });
  assert.equal(moveSettings(h.data), '');
  assert.equal(json(path.join(h.data, 'settings.json')).theme, 'new');
  fs.rmSync(h.data, { recursive: true });
  assert.equal(moveSettings(h.data), 'moved');
});

test('a library in another place, or with something in the way, stays where it is', () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'assistttant-cli-lib-'));
  const a = home(other);
  moveSettings(a.data);
  assert.equal(moveLibrary(a.data, { home: a.dir }), false);
  assert.equal(json(path.join(a.data, 'settings.json')).libraryPath, other);

  const b = home();
  moveSettings(b.data);
  put(path.join(b.lib, 'Mine.txt'), 'keep');
  assert.equal(moveLibrary(b.data, { home: b.dir }), false);
  assert.equal(json(path.join(b.data, 'settings.json')).libraryPath, b.oldLib);
  assert.equal(fs.readFileSync(path.join(b.oldLib, 'Note.md'), 'utf8'), 'hello');
  assert.equal(fs.readFileSync(path.join(b.lib, 'Mine.txt'), 'utf8'), 'keep');
});
