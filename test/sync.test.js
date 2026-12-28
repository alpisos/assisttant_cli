import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DriveBackend, Google } from '../src/main/google.js';
import { Library } from '../src/main/library.js';
import { badPath, decide, FolderBackend, SyncEngine } from '../src/main/sync.js';

/** Just enough of Drive v3 to exercise the backend, including its quirk of allowing duplicate names. */
function fakeDrive() {
  const files = new Map();
  const uploads = new Map();
  let n = 0;
  const tick = () => new Date(1.8e12 + ++n * 1000).toISOString();
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const create = (meta, data) => {
    const f = { id: `id${++n}`, createdTime: tick(), modifiedTime: tick(), trashed: false, mimeType: 'application/octet-stream', ...meta };
    if (data) Object.assign(f, { data, size: String(data.length), md5Checksum: createHash('md5').update(data).digest('hex') });
    files.set(f.id, f);
    return f;
  };
  const f = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    if (url.hostname === 'oauth2.googleapis.com') return json({ access_token: 'tok', expires_in: 3600 });
    assert.equal(init.headers.authorization, 'Bearer tok');
    if (url.hostname === 'upload.test') {
      const { id, meta } = uploads.get(url.pathname);
      const data = Buffer.from(init.body);
      if (!id) return json(create(meta, data));
      return json(Object.assign(files.get(id), { data, size: String(data.length), md5Checksum: createHash('md5').update(data).digest('hex'), modifiedTime: tick() }));
    }
    const id = url.pathname.split('/files/')[1];
    if (url.pathname.startsWith('/upload')) {
      uploads.set(`/${++n}`, { id, meta: JSON.parse(init.body) });
      return new Response('', { headers: { location: `https://upload.test/${n}` } });
    }
    if (method === 'POST') return json(create(JSON.parse(init.body)));
    if (method === 'PATCH') return json(Object.assign(files.get(id), JSON.parse(init.body)));
    if (!id) return json({ files: [...files.values()].filter((x) => !x.trashed && x.appProperties?.assistttantSync === '1') });
    if (url.searchParams.get('alt') === 'media') return new Response(files.get(id).data);
    return files.has(id) ? json(files.get(id)) : json({ error: { message: 'not found' } }, 404);
  };
  return { fetch: f, files, create };
}

function rig(t, kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistttant-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(shared);
  const drive = fakeDrive();
  const secrets = { get: () => 'x', has: () => true, set() {} };
  const device = (name) => {
    const library = new Library(path.join(dir, name), path.join(dir, `${name}-history`));
    const engine = new SyncEngine({ library, stateFile: path.join(dir, `${name}-state.json`), device: name });
    const backend = kind === 'drive' ? new DriveBackend(new Google({ secrets, openExternal() {}, fetch: /** @type {any} */ (drive.fetch) })) : new FolderBackend(shared);
    const at = (p) => path.join(library.root, p);
    return {
      library, engine, backend,
      sync: (o) => engine.sync(backend, o),
      put: (p, s) => { fs.mkdirSync(path.dirname(at(p)), { recursive: true }); fs.writeFileSync(at(p), s); },
      get: (p) => (fs.existsSync(at(p)) ? fs.readFileSync(at(p), 'utf8') : null),
      del: (p) => fs.rmSync(at(p)),
      files: () => fs.readdirSync(library.root, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name).sort(),
    };
  };
  return { a: device('laptop'), b: device('desktop'), shared, drive };
}

for (const kind of ['folder', 'drive']) {
  test(`${kind}: create, edit, delete and conflict between two computers`, async (t) => {
    const { a, b } = rig(t, kind);
    a.put('Notes/one.md', 'v1');
    a.put('Notes/deep/er/ünï code.md', 'deep');
    a.put('.assistttant/chats/c.json', '{}');
    a.put('Images/p.png', Buffer.from([0, 1, 2, 255]));
    assert.equal((await a.sync()).uploaded, 4);
    assert.equal((await b.sync()).downloaded, 4);
    assert.equal(b.get('Notes/deep/er/ünï code.md'), 'deep');
    assert.deepEqual(fs.readFileSync(path.join(b.library.root, 'Images/p.png')), Buffer.from([0, 1, 2, 255]));

    const idle = await b.sync();
    assert.equal(idle.uploaded + idle.downloaded + idle.deleted, 0, 'nothing to do the second time');

    b.put('Notes/one.md', 'v2 from desktop');
    await b.sync();
    await a.sync();
    assert.equal(a.get('Notes/one.md'), 'v2 from desktop');

    a.del('Images/p.png');
    await a.sync();
    await b.sync();
    assert.equal(b.get('Images/p.png'), null);

    a.put('Notes/one.md', 'laptop edit');
    b.put('Notes/one.md', 'desktop edit!');
    await a.sync();
    const r = await b.sync();
    assert.equal(r.conflicts.length, 1);
    assert.equal(b.get('Notes/one.md'), 'laptop edit');
    assert.equal(b.get(r.conflicts[0]), 'desktop edit!');
    await b.sync();
    await a.sync();
    assert.equal(a.get(r.conflicts[0]), 'desktop edit!');
    assert.deepEqual(a.files(), b.files());

    a.del('Notes/one.md');
    b.put('Notes/one.md', 'edited after delete');
    await a.sync();
    await b.sync();
    await a.sync();
    assert.equal(a.get('Notes/one.md'), 'edited after delete', 'an edit beats a deletion');
  });
}

test('both computers start with files, some the same', async (t) => {
  const { a, b } = rig(t, 'drive');
  a.put('same.md', 's'); b.put('same.md', 's');
  a.put('diff.md', 'A'); b.put('diff.md', 'BB');
  await a.sync(); await b.sync(); await b.sync(); await a.sync();
  assert.deepEqual(a.files(), b.files());
  assert.equal(a.files().length, 3);
});

test('Drive duplicates never hide different content, and unsafe names are refused', async (t) => {
  const { a, drive } = rig(t, 'drive');
  a.put('n.md', 'one');
  await a.sync();
  const root = [...drive.files.values()].find((f) => f.appProperties?.assistttantRoot);
  const tag = { appProperties: { assistttantSync: '1' }, parents: [root.id] };
  drive.create({ name: 'n.md', ...tag }, Buffer.from('other'));
  drive.create({ name: '..', ...tag }, Buffer.from('evil'));
  drive.create({ name: '../../evil.txt', ...tag }, Buffer.from('evil'));
  const r = await a.sync();
  assert.equal(r.problems.filter((p) => p.reason === 'unsafe name').length, 2);
  const texts = a.files().map((f) => a.get(f)).sort();
  assert.deepEqual(texts, ['one', 'other']);
});

test('a missing library or a mass deletion stops the sync', async (t) => {
  const { a, b, shared } = rig(t, 'folder');
  for (let i = 0; i < 20; i++) a.put(`f${i}.md`, `${i}`);
  await a.sync(); await b.sync();
  for (let i = 0; i < 20; i++) a.del(`f${i}.md`);
  assert.equal((await a.sync()).blocked, 'mass-delete');
  assert.equal(fs.existsSync(path.join(shared, 'f3.md')), true);
  assert.equal((await a.sync({ allowMassDelete: true })).deleted, 20);
  fs.rmSync(b.library.root, { recursive: true });
  await assert.rejects(b.sync(), /missing/);
  fs.rmSync(shared, { recursive: true });
  await assert.rejects(a.sync(), /not available/);
});

test('pictures: one still shown by a chat is kept, and deleting a long chat is not a mass deletion', async (t) => {
  const { a, b, shared } = rig(t, 'folder');
  const picture = (i) => `.assistttant/pictures/${String(i).padStart(64, '0')}.png`;
  for (let i = 0; i < 30; i++) a.put(picture(i), `picture ${i}`);
  for (let i = 0; i < 3; i++) a.put(`note${i}.md`, 'x');
  a.put('.assistttant/chats/long.json', '{}');
  await a.sync(); await b.sync();

  a.engine.pictureUse = async () => () => false;
  let leaving;
  b.engine.pictureUse = async (set) => { leaving = set; return (rel) => rel === picture(7); }; // a chat made on b shows picture 7
  a.del('.assistttant/chats/long.json');
  for (let i = 0; i < 30; i++) a.del(picture(i));
  const r = await a.sync();
  assert.equal(r.blocked, undefined);
  assert.equal(r.deleted, 31);
  await b.sync();
  assert.ok(leaving.has('.assistttant/chats/long.json'), 'a chat that is going away does not keep its pictures');
  assert.equal(b.get(picture(6)), null);
  assert.equal(b.get(picture(7)), 'picture 7');
  await a.sync();
  assert.equal(a.get(picture(7)), 'picture 7', 'put back for every computer');

  // Pictures do not weaken the guard for everything else.
  for (let i = 0; i < 40; i++) a.put(picture(100 + i), 'p');
  for (let i = 0; i < 15; i++) a.put(`f${i}.md`, `${i}`);
  await a.sync();
  for (let i = 0; i < 15; i++) a.del(`f${i}.md`);
  assert.equal((await a.sync()).blocked, 'mass-delete');
  assert.ok(fs.existsSync(path.join(shared, 'f3.md')));
});

test('deleted and replaced files stay recoverable', async (t) => {
  const { a, b } = rig(t, 'folder');
  a.put('x.md', 'old'); await a.sync(); await b.sync();
  a.put('x.md', 'newer'); await a.sync(); await b.sync();
  a.del('x.md'); await a.sync(); await b.sync();
  const kept = fs.readdirSync(b.library.historyDir).map((f) => fs.readFileSync(path.join(b.library.historyDir, f), 'utf8')).sort();
  assert.deepEqual(kept, ['newer', 'old']);
});

test('decisions and Windows names', () => {
  assert.equal(decide('a', 'a', undefined), 'same');
  assert.equal(decide(undefined, 'b', 'b'), 'delete-remote');
  assert.equal(decide(undefined, 'c', 'b'), 'download');
  assert.equal(decide('c', undefined, 'b'), 'upload');
  assert.ok(badPath('a/con.txt', 'win32'));
  assert.ok(badPath('a:b', 'win32'));
  assert.equal(badPath('a:b', 'linux'), '');
  assert.ok(badPath('a/../b', 'linux'));
});

test('Google sign-in uses PKCE, ignores forged callbacks and stores only the refresh token', async () => {
  const data = { googleClientId: 'cid', googleClientSecret: 'sec' };
  const secrets = { get: (k) => data[k] ?? '', has: (k) => Boolean(data[k]), set: (k, v) => { data[k] = v; } };
  let challenge;
  let forged;
  const google = new Google({
    secrets,
    fetch: /** @type {any} */ (async (url, init) => {
      const body = init.body;
      assert.equal(url, 'https://oauth2.googleapis.com/token');
      if (body.get('grant_type') === 'refresh_token') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      assert.equal(body.get('code'), 'good');
      assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), challenge);
      return Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 });
    }),
    openExternal: async (link) => {
      const q = new URL(link).searchParams;
      challenge = q.get('code_challenge');
      assert.equal(q.get('scope'), 'https://www.googleapis.com/auth/drive.file');
      forged = (await fetch(`${q.get('redirect_uri')}/?code=evil&state=wrong`)).status;
      await fetch(`${q.get('redirect_uri')}/?code=good&state=${q.get('state')}`);
    },
  });
  await google.connect('app');
  assert.equal(forged, 404);
  assert.equal(data.googleRefreshToken, 'r');
  assert.equal(google.connected, true);
  google.access = null;
  await assert.rejects(google.search('x'), /expired/);
  assert.equal(google.connected, false);
});
