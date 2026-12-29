import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContextItems, describeItem } from '../src/main/context.js';
import { Library } from '../src/main/library.js';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assisttant-cli-context-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const library = new Library(path.join(dir, 'lib'), path.join(dir, 'history'));
  return { library, items: new ContextItems(library), names: () => fs.readdirSync(path.join(library.root, '.assistttant/context')) };
}
const shown = (list) => list.map(describeItem);

test('items get lasting numbers, and a change can be undone', async (t) => {
  const { items, library } = setup(t);
  await items.save('a', { title: ' One\n line ', text: ' first ' });
  const two = await items.save('a', { title: 'Two', text: 'second' });
  await items.save('b', { title: 'Other', text: 'chat' });
  assert.deepEqual(shown(await items.list('a')), ['#1 One line: first', '#2 Two: second']);
  assert.deepEqual(shown(await items.list('b')), ['#1 Other: chat']);
  const { undo } = await items.save('a', { id: two.item.id, title: 'Two', text: 'changed' });
  assert.deepEqual(shown(await items.list('a')).at(-1), '#2 Two: changed');
  await library.restore(library.resolve(undo.path).abs, undo.backup);
  assert.deepEqual(shown(await items.list('a')).at(-1), '#2 Two: second');
  await assert.rejects(items.save('a', { title: ' ', text: 'x' }), /needs a title/);
  await assert.rejects(items.save('b', { id: two.item.id, title: 'x', text: 'x' }), /no longer exists/, 'not an item of that session');
  await assert.rejects(items.remove('a', '../chats/a'), /no longer exists/);
});

test('an item shared by two chats stays until neither uses it', async (t) => {
  const { items, names, library } = setup(t);
  const { item } = await items.save('a', { title: 'Size', text: '42' });
  const file = path.join(library.root, '.assistttant/context', `${item.id}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), chats: ['a', 'branch'] }));
  await items.remove('a', item.id);
  assert.deepEqual(await items.list('a'), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).chats, ['branch']);
  await items.save('a', { title: 'x', text: 'y' });
  await items.forget('a (conflict pc 1)');
  assert.equal(names().length, 2, 'deleting a conflict copy leaves the items of the real chat');
  await items.forget('a');
  assert.deepEqual(names(), [`${item.id}.json`]);
});

test('chats of one session share a numbered list, and only that one', async (t) => {
  const { library } = setup(t);
  const items = new ContextItems(library, async (id) => (id === 'far' ? 'far' : 'root'));
  await items.save('root', { title: 'One', text: '1' });
  const { item } = await items.save('branch', { title: 'Two', text: '2' });
  assert.equal(item.n, 2);
  assert.deepEqual((await items.others('root')).map((i) => i.n), [2]);
  await items.use('root', [2]);
  await items.save('root', { id: item.id, title: 'Two', text: 'changed' });
  assert.deepEqual(shown(await items.list('branch')), ['#2 Two: changed']);
  await assert.rejects(items.share('root', item.id, ['far']), /another session/);
  await assert.rejects(items.use('far', [1]), /no item #1/);
  await items.forget('root');
  assert.deepEqual(shown(await items.list('branch')), ['#2 Two: changed']);
  assert.equal((await items.others('branch')).length, 0);
});

test('two computers that used the same number agree on new ones', async (t) => {
  const one = setup(t); const two = setup(t);
  await one.items.save('a', { title: 'From one', text: '1' });
  await new Promise((ok) => setTimeout(ok, 5));
  await two.items.save('a', { title: 'From two', text: '2' });
  for (const [from, to] of [[one, two], [two, one]]) {
    for (const n of from.names()) fs.copyFileSync(path.join(from.library.root, '.assistttant/context', n), path.join(to.library.root, '.assistttant/context', n));
  }
  const expected = ['#1 From one: 1', '#2 From two: 2'];
  assert.deepEqual(shown(await one.items.list('a')), expected);
  assert.deepEqual(shown(await two.items.list('a')), expected);
  for (const n of one.names()) assert.equal(fs.readFileSync(path.join(one.library.root, '.assistttant/context', n), 'utf8'), fs.readFileSync(path.join(two.library.root, '.assistttant/context', n), 'utf8'));
});
