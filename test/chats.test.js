import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChatStore, fold } from '../src/main/chats.js';
import { Library } from '../src/main/library.js';

const bytes = (seed) => Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 7 + seed) % 256));
const image = (seed, media_type = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type, data: bytes(seed).toString('base64') } });
const nameOf = (seed, ext = 'png') => `${createHash('sha256').update(bytes(seed)).digest('hex')}.${ext}`;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistttant-cli-chats-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const library = new Library(path.join(dir, 'lib'), path.join(dir, 'history'));
  const chats = new ChatStore(library);
  const file = (id) => path.join(chats.dir, `${id}.json`);
  return {
    library, chats, file,
    pictures: () => (fs.existsSync(chats.pictureDir) ? fs.readdirSync(chats.pictureDir).sort() : []),
    /** A chat as versions before 0.3 wrote it. */
    old: (id, messages) => fs.writeFileSync(file(id), JSON.stringify({ id, title: id, created: 'c', updated: '2026-01-01T00:00:00.000Z', device: 'pc', messages, undo: {}, usage: {} })),
  };
}
const user = (...content) => ({ role: 'user', content });
const result = (...content) => ({ type: 'tool_result', tool_use_id: 'x', content });

test('saving moves pictures out, once each, and leaves what goes to Claude alone', async (t) => {
  const s = setup(t);
  const chat = s.chats.create('pc');
  const content = [image(1), { type: 'text', text: 'look' }];
  const inTool = result({ type: 'text', text: 'two' }, image(2, 'image/jpeg'), image(1));
  chat.messages.push({ role: 'user', content }, user(inTool), { role: 'user', content: 'plain text' });
  await s.chats.save(chat);

  assert.equal(content[0].source.type, 'base64', 'the message being sent still holds the picture');
  assert.equal(inTool.content[1].source.type, 'base64');
  assert.deepEqual(s.pictures(), [nameOf(1), nameOf(2, 'jpg')].sort());
  assert.deepEqual(fs.readFileSync(s.chats.picturePath(nameOf(2, 'jpg'))), bytes(2));
  const text = fs.readFileSync(s.file(chat.id), 'utf8');
  assert.doesNotMatch(text, /base64/);
  const saved = await s.chats.load(chat.id);
  assert.deepEqual(saved.messages[0].content[0], { type: 'image', source: { type: 'file', media_type: 'image/png', file: nameOf(1) } });
  assert.equal(saved.messages[1].content[0].content[2].source.file, nameOf(1), 'a repeated picture shares one file');
});

test('older chats are converted without losing anything, and the old file is kept', async (t) => {
  const s = setup(t);
  const odd = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'not really base64!' } };
  const messages = [user(image(1), { type: 'text', text: 'hi' }), user(result(image(2))), user(odd)];
  s.old('a', messages);
  s.old('light', [user({ type: 'text', text: 'no pictures' })]);
  const before = fs.readFileSync(s.file('a'), 'utf8');
  assert.deepEqual(await s.chats.heavy(), ['a']);

  const working = s.chats.convert('a');
  assert.equal(s.chats.isBusy('.assistttant/chats/a.json'), true, 'sync stays away from the first moment');
  assert.equal(await working, true);
  assert.equal(s.chats.isBusy('.assistttant/chats/a.json'), false);

  const chat = await s.chats.load('a');
  assert.equal(chat.updated, '2026-01-01T00:00:00.000Z', 'the chat keeps its place in the list');
  assert.equal(chat.messages[2].content[0].source.data, 'not really base64!', 'what cannot be restored exactly stays put');
  const back = (b) => (b.type === 'tool_result' ? { ...b, content: b.content.map(back) }
    : b.source?.type === 'file' ? { type: 'image', source: { type: 'base64', media_type: b.source.media_type, data: fs.readFileSync(s.chats.picturePath(b.source.file)).toString('base64') } } : b);
  assert.equal(JSON.stringify({ ...chat, messages: chat.messages.map((m) => ({ ...m, content: m.content.map(back) })) }).length, JSON.stringify({ undo: {}, usage: {}, ...JSON.parse(before) }).length);
  assert.deepEqual(chat.messages.map((m) => m.content.map(back)), messages.map((m) => m.content));
  const [kept] = fs.readdirSync(s.library.historyDir);
  assert.equal(fs.readFileSync(path.join(s.library.historyDir, kept), 'utf8'), before);

  // Another computer converting the same chat writes the same bytes, so sync sees no conflict.
  const other = setup(t);
  fs.writeFileSync(other.file('a'), before);
  await other.chats.convert('a');
  assert.equal(fs.readFileSync(other.file('a'), 'utf8'), fs.readFileSync(s.file('a'), 'utf8'));
  assert.equal(await s.chats.convert('a'), false, 'nothing more to do');
});

test('a message saved while its chat is converted is not lost', async (t) => {
  const s = setup(t);
  s.old('a', [user(image(1))]);
  const chat = await s.chats.load('a');
  s.chats.open.set('a', chat);
  const converting = s.chats.convert('a');
  chat.messages.push(user({ type: 'text', text: 'new' }, image(3)));
  await Promise.all([converting, s.chats.save(chat)]);
  const saved = await s.chats.load('a');
  s.chats.open.delete('a');
  assert.equal(JSON.parse(fs.readFileSync(s.file('a'), 'utf8')).messages.length, 2);
  assert.equal(saved.messages[1].content[1].source.file, nameOf(3));
});

test('deleting a chat removes only the pictures no other chat shows', async (t) => {
  const s = setup(t);
  for (const [id, seeds] of [['a', [1, 2]], ['b', [2, 3]]]) {
    s.old(id, [user(...seeds.map((n) => image(n)))]);
    await s.chats.convert(id);
  }
  const inUse = await s.chats.pictureUse(new Set(['.assistttant/chats/b.json']));
  assert.equal(inUse(`.assistttant/pictures/${nameOf(1)}`), true);
  assert.equal(inUse(`.assistttant/pictures/${nameOf(3)}`), false);

  await s.chats.remove('a');
  assert.deepEqual(s.pictures(), [nameOf(2), nameOf(3)].sort());
  fs.writeFileSync(s.file('broken'), '{ half a file');
  await s.chats.remove('b');
  assert.equal(s.pictures().length, 2, 'a chat that cannot be read may need them, so they stay');
});

test('picture names cannot lead anywhere else', (t) => {
  const { chats } = setup(t);
  for (const name of ['../chats/a.json', `${'a'.repeat(64)}.svg`, '', `x${'a'.repeat(64)}.png`]) assert.throws(() => chats.picturePath(name), /Invalid/);
});

test('search finds words in any chat, whatever the accents, and skips what is not said', async (t) => {
  const s = setup(t);
  const say = (role, text) => ({ role, content: [{ type: 'text', text }] });
  s.old('coffee', [say('user', '<app_context>\nKadıköy secret\n</app_context>'), say('user', 'Where in KADIKÖY is good coffee?'), say('assistant', `${'long intro '.repeat(20)}BLAK in Kadıköy has İyi kahve.`), { role: 'note', content: 'Refreshed kadikoy' }]);
  s.old('many', Array.from({ length: 20 }, () => say('user', 'kadikoy again')));
  fs.utimesSync(s.file('many'), new Date(), new Date());
  const hits = await s.chats.search('kadikoy');
  assert.equal(hits.filter((h) => h.chat === 'many').length, 8, 'one chat does not fill the list');
  assert.deepEqual(hits.filter((h) => h.chat === 'coffee').map((h) => [h.i, h.who]), [[2, 'Assistant'], [1, 'User']]);
  const [hit] = await s.chats.search('iyi blak');
  assert.match(hit.text, /^\.\.\..*BLAK in Kadıköy/);
  assert.deepEqual(await s.chats.search('kadikoy tea'), []);
  assert.deepEqual(await s.chats.search('  '), []);
  s.old('asked', [{ role: 'assistant', content: [{ type: 'tool_use', id: 'q', name: 'ask_user', input: { question: 'Which colour?' } }] }, user({ type: 'tool_result', tool_use_id: 'q', content: 'The user answered: Purple' })]);
  assert.deepEqual((await s.chats.search('purple')).map((h) => [h.i, h.who, h.text]), [[0, 'User', 'Purple']], 'an answer is found where the chat shows it');
  assert.equal(fold('İIıŞğÜ ß é').length, 'İIıŞğÜ ß é'.length);
});

test('the chat list sends the interface only what it shows', async (t) => {
  const s = setup(t);
  s.old('a', [user(image(1))]);
  assert.deepEqual(await s.chats.list(), [{ id: 'a', title: 'a', created: 'c', updated: '2026-01-01T00:00:00.000Z', device: 'pc', running: false, conflict: false, parent: null, finished: false, branches: 0 }]);
});

const names = (tree) => Object.fromEntries(tree.map((c) => [c.title, [tree.find((p) => p.id === c.parent)?.title ?? '', c.deleted ? 'deleted' : '']]));

test('branches: deleting one chat moves its branches up, deleting all of them can be undone', async (t) => {
  const { chats, old } = setup(t);
  old('root', []);
  const make = async (parent, title) => (await chats.branch(parent, { title, device: 'pc' })).id;
  const mid = await make('root', 'mid');
  const leaf = await make(mid, 'leaf');
  await make(leaf, 'tip');
  assert.equal(await chats.sessionOf(leaf), 'root');
  assert.equal((await chats.list()).find((c) => c.id === 'root').branches, 3);
  assert.deepEqual((await chats.family(mid)).branches.map((b) => b.title), ['leaf']);
  const before = (await chats.load(leaf)).updated;

  assert.deepEqual(await chats.discard(mid, false), [mid]);
  assert.deepEqual(names(await chats.tree()), { root: ['', ''], mid: ['root', 'deleted'], leaf: ['root', ''], tip: ['leaf', ''] });
  assert.equal((await chats.load(leaf)).updated, before, 'moving is not new activity');
  assert.equal((await chats.discard(leaf, true)).length, 2);
  assert.deepEqual((await chats.list()).map((c) => c.id), ['root']);
  await chats.restore(leaf);
  assert.deepEqual(names(await chats.tree()), { root: ['', ''], mid: ['root', 'deleted'], leaf: ['root', ''], tip: ['leaf', ''] });

  await chats.discard('root', false);
  assert.equal(await chats.sessionOf(leaf), 'root', 'the branches keep their shared context items');
  assert.deepEqual(await chats.expired(), []);
  assert.deepEqual((await chats.expired(30, Date.now() + 31 * 86_400_000)).sort(), [mid, 'root'].sort());
  await assert.rejects(chats.restore(leaf), /not deleted/);

  chats.open.set(leaf, await chats.load(leaf));
  await assert.rejects(chats.discard(leaf, true), /Stop the task/);
});

test('moving a chat takes its branches along, changes session only when needed, and can be undone', async (t) => {
  const { chats, old } = setup(t);
  old('fashion', []); old('boots', []);
  const make = async (parent, title) => (await chats.branch(parent, { title, device: 'pc' })).id;
  const red = await make('boots', 'red');
  const gone = await make('boots', 'gone');
  await chats.discard(gone, false);
  const session = (...ids) => Promise.all(ids.map((id) => chats.sessionOf(id)));

  const joined = await chats.move('boots', 'fashion');
  assert.deepEqual([joined.from, joined.to, joined.ids.length], ['boots', 'fashion', 3]);
  assert.deepEqual(await session('boots', red, gone), ['fashion', 'fashion', 'fashion'], 'deleted branches too');
  assert.equal((await chats.load('boots')).pick, true, 'Claude looks at the items of the new parent');
  assert.equal((await chats.load(red)).pick, true, 'its own branch still has to choose as before');
  await assert.rejects(chats.move('fashion', red), /own branches/);
  await assert.rejects(chats.move('boots', 'boots'), /own branches/);
  await assert.rejects(chats.move('boots', gone), /no longer exists/);
  assert.equal(await chats.move('boots', 'fashion'), null, 'already there');

  const inside = await chats.move(red, 'fashion');
  assert.equal(inside.from, inside.to);
  const alone = await chats.move('boots', null);
  assert.ok(!['fashion', 'boots'].includes(alone.to), 'a session id is never used twice');
  assert.deepEqual(await session('boots', red), [alone.to, 'fashion']);
  assert.equal(await chats.move('boots', null), null);

  const late = await make('boots', 'made later');
  assert.deepEqual((await chats.moveBack(alone)).sort(), ['boots', gone, late].sort());
  assert.deepEqual(await session('boots', late), ['fashion', 'fashion']);
  await chats.moveBack(inside);
  await chats.moveBack(joined);
  const back = await chats.load('boots');
  assert.deepEqual([back.parent, back.pick, back.tree], [undefined, undefined, 'boots']);
  assert.deepEqual(names(await chats.tree()).red, ['boots', '']);

  chats.open.set(red, await chats.load(red));
  await assert.rejects(chats.move('boots', 'fashion'), /Wait until the task/);
});

test('a detail changed while a task starts or runs is kept, and so are its messages', async (t) => {
  const { chats, old } = setup(t);
  old('a', []);
  const marked = chats.mark('a', { parent: 'p' });
  const chat = await chats.load('a');
  chats.open.set('a', chat);
  chat.messages.push(user({ type: 'text', text: 'hi' }));
  const saved = chats.save(chat);
  const renamed = chats.rename('a', 'New name');
  await Promise.all([marked, saved, renamed]);
  await chats.save(chat);
  chats.open.clear();
  const now = await chats.load('a');
  assert.deepEqual([now.title, now.parent, now.messages.length], ['New name', 'p', 1]);
});

test('the files of a chat: attached, made or changed there, and still in the library', async (t) => {
  const { chats, old, library } = setup(t);
  const add = (...paths) => { for (const p of paths) { fs.mkdirSync(path.dirname(path.join(library.root, p)), { recursive: true }); fs.writeFileSync(path.join(library.root, p), 'x'); } };
  add('Notes/a.md', 'Notes/b (2).md', 'Inbox/one, two.png', 'Inbox/c.png', 'New/moved.md', 'read.md', 'Web/pic.jpg', 'told.md');
  const messages = [];
  const step = (name, input, content, is_error) => {
    const id = String(messages.length);
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }, user({ type: 'tool_result', tool_use_id: id, content, ...(is_error && { is_error }) }));
  };
  messages.push(user({ type: 'text', text: 'look\n\n[Attached from the library: Inbox/gone.png, Inbox/one, two.png, Inbox/c.png]' }));
  step('write_file', { path: path.join(library.root, 'Notes/a.md'), content: '' }, 'Created Notes/a.md');
  step('edit_file', { path: 'Notes/b (2).md' }, 'Edited Notes/b (2).md (2 replacements)');
  step('save_from_web', { url: 'x' }, 'Saved Web/pic.jpg (10 bytes, image/jpeg)');
  step('write_file', { path: 'Old/moved.md' }, 'Created Old/moved.md');
  step('move_file', { from: 'Old', to: 'New' }, 'Moved Old to New');
  step('read_file', { path: 'read.md' }, 'Created read.md');
  step('drive_read', { file_id: 'x' }, 'Notes\nSaved told.md');
  step('write_file', { path: 'told.md' }, 'Created told.md', true);
  step('write_file', { path: '/etc/hosts' }, 'Created /etc/hosts');
  old('a', messages);
  assert.deepEqual((await chats.tree())[0].files, ['Inbox/c.png', 'Inbox/one, two.png', 'New/moved.md', 'Notes/a.md', 'Notes/b (2).md', 'Web/pic.jpg']);
});
