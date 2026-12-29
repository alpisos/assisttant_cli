// Drives the real app against a fake Claude Code (test/fake-claude.mjs). Run with: npm run test:e2e
// Set ASSISTTTANT_SHOTS to a folder to keep screenshots.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow } from 'electron';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistttant-e2e-'));
const lib = path.join(dir, 'library');
const shared = path.join(dir, 'shared');
const shots = process.env.ASSISTTTANT_SHOTS;
fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
fs.mkdirSync(shared);
fs.mkdirSync(path.join(lib, 'Images'), { recursive: true });
fs.copyFileSync(path.join(import.meta.dirname, '..', 'build', 'icon.png'), path.join(lib, 'Images', 'icon.png'));
fs.writeFileSync(path.join(lib, 'Shopping.md'), '# Shopping\n\n- Milk\n- Bread\n');
fs.writeFileSync(path.join(dir, 'data', 'settings.json'), JSON.stringify({ libraryPath: lib, deviceName: 'laptop', syncMode: 'folder', syncFolder: shared, hotkey: '' }));

const icon = fs.readFileSync(path.join(import.meta.dirname, '..', 'build', 'icon.png'));
const site = http.createServer((q, r) => {
  if (q.url?.startsWith('/pic')) { r.setHeader('content-type', 'image/png'); r.end(icon); return; }
  if (q.url === '/board') {
    // Like a real board: 23 pictures, only those near the screen are in the page.
    r.setHeader('content-type', 'text/html');
    r.end(`<title>Board</title><body style="margin:0;position:relative;height:${23 * 400}px"><script>
      const draw = () => { document.body.innerHTML = ''; for (let i = 0; i < 23; i++) { const y = i * 400; if (Math.abs(y - scrollY) > 900) continue;
        const a = document.createElement('a'); a.href = '/pin/' + i; a.innerHTML = '<img alt="Pin ' + i + '" src="/pic' + i + '" style="position:absolute;width:200px;height:300px;top:' + y + 'px"><img src="/pic-icon" width=20 height=20>'; document.body.append(a); } };
      draw(); addEventListener('scroll', draw);
    </script>`);
    return;
  }
  r.setHeader('content-type', 'text/html');
  r.end('<title>Form page</title><body style="font-family:sans-serif"><h1>Test form</h1><input placeholder="Your name" id=n><input type=password placeholder=Secret><button onclick="document.title=\'Hello \'+n.value;out.innerText=\'Hello \'+n.value">Greet</button><p id=out></p>');
});
await new Promise((ok) => site.listen(0, '127.0.0.1', () => ok()));
const siteUrl = `http://127.0.0.1:${/** @type {any} */ (site.address()).port}/`;

const script = path.join(dir, 'script.json');
const log = path.join(dir, 'claude-log.jsonl');
fs.writeFileSync(script, JSON.stringify([[
  { tool: 'update_plan', input: { steps: [{ text: 'Write the trip note', status: 'doing' }, { text: 'Check the clock', status: 'todo' }, { text: 'Ask about the hotel', status: 'todo' }] } },
  { tool: 'write_file', input: { path: 'Trips/Izmir.md', content: '# Izmir weekend\n\n| Day | Plan |\n|---|---|\n| Sat | Kemeralti |\n\n<img src=x onerror="document.title=\'pwned\'">\n' } },
  { tool: 'run_command', input: { command: 'echo "it is time"', purpose: 'Check the clock' } },
  { tool: 'update_plan', input: { steps: [{ text: 'Write the trip note', status: 'done' }, { text: 'Check the clock', status: 'done' }, { text: 'Ask about the hotel', status: 'doing' }] } },
  { tool: 'ask_user', input: { question: 'Which kind of hotel do you want?', options: ['Near the sea', 'Old town'] } },
  { tool: 'browser_open', input: { url: siteUrl } },
  { tool: 'browser_type', input: { ref: 1, text: 'x' } },
  { tool: 'browser_type', input: { ref: 0, text: 'Ada' } },
  { tool: 'browser_click', input: { ref: 2, purpose: 'Greet' } },
  { tool: 'browser_screenshot', input: {} },
  { tool: 'browser_open', input: { url: `${siteUrl}board` } },
  { tool: 'browser_images', input: {} },
  { tool: 'browser_images', input: { limit: 5 } },
  { text: 'Your trip note is in **Trips/Izmir.md**.\n\nI also opened the test form and checked `the clock`. <script>document.title="pwned"</script>' },
]]));
const results = (name) => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((e) => e.kind === 'mcp' && e.name === name).map((e) => e.result.content.map((c) => c.text ?? c).map((c) => (typeof c === 'string' ? c : c)));
const textOf = (name, i = 0) => results(name)[i].filter((c) => typeof c === 'string').join('\n');

Object.assign(process.env, {
  ASSISTTTANT_USER_DATA: path.join(dir, 'data'), ASSISTTTANT_CLAUDE: path.join(import.meta.dirname, 'fake-claude.mjs'),
  FAKE_CLAUDE_SCRIPT: script, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_SESSIONS: path.join(dir, 'sessions.txt'),
});
const watchdog = setTimeout(() => { console.error('FAILED: timed out'); app.exit(1); }, 90_000);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

await import('../src/main/main.js');
// Electron emits "ready" only after this module has finished loading, so the run cannot be awaited here.
app.whenReady().then(async () => {
while (!BrowserWindow.getAllWindows().length) await sleep(50);
const win = BrowserWindow.getAllWindows()[0];
const problems = [];
win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') problems.push(e.message); });

const js = (code) => win.webContents.executeJavaScript(code);
const until = async (code, what = code, tries = 150) => {
  for (let i = 0; i < tries; i++) { if (await js(`Boolean(${code})`).catch(() => false)) return; await sleep(100); }
  throw new Error(`Never happened: ${what}\n${await js('document.body.innerText')}`);
};
const shot = async (name) => { if (shots) { await sleep(300); fs.writeFileSync(path.join(shots, `${name}.png`), (await win.webContents.capturePage()).toPNG()); } };
const click = (selector, text) => js(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.includes(${JSON.stringify(text)})); if (!el) throw new Error('no ' + ${JSON.stringify(text)}); el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); el.click(); })()`);
const api = (...args) => js(`window.assistttant.call(...${JSON.stringify(args)})`);

try {
  await until("document.querySelector('.tour h2')?.textContent.startsWith('Welcome')", 'first-run tour');
  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }))");
  for (const [i, title] of ['Chat', 'Work', 'Files', 'Web', 'Status bar', 'Connect Claude'].entries()) {
    await click('.tour button', 'Next');
    await until(`document.querySelector('.tour h2')?.textContent === ${JSON.stringify(title)}`, title);
    const seenWhole = await js("(() => { const r = document.querySelector('.tour').getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })()");
    assert.ok(seenWhole, `${title} card is on screen`);
    await shot(`tour-${i + 1}`);
  }
  await click('.tour button', 'Finish');
  await until("document.querySelector('.help')", 'help tab');
  assert.equal(fs.existsSync(path.join(lib, 'Notes')), false, 'shortcuts are off during the tour');
  await sleep(300);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'settings.json'), 'utf8')).seenTour, true);
  await shot('help');
  await js("(() => { const i = document.querySelector('.help input'); i.value = 'undo'; i.dispatchEvent(new Event('input')); for (const d of document.querySelectorAll('.help details:not([hidden])')) d.open = true; document.querySelector('.help input').scrollIntoView(); })()");
  assert.ok(await js("document.querySelectorAll('.help details:not([hidden])').length") >= 1);
  await shot('help-search');
  await click('.examples button', 'Remind me');
  assert.match(await js("document.querySelector('#input').value"), /^Remind me/);
  await click('.tab', 'Work');
  await until("document.querySelector('.banner')", 'start screen');
  await shot('1-start');

  await js("document.querySelector('#input').value = 'Plan a weekend in Izmir'; document.querySelector('#composer').requestSubmit()");
  await until("document.querySelector('.prompt pre')?.textContent.includes('it is time')", 'command approval');
  await shot('2-approval');
  await click('.prompt button', 'Allow');
  await until("document.querySelector('.prompt h3')?.textContent.includes('hotel')", 'question');
  await shot('3-question');
  await js("document.querySelector('#input').value = 'Old town, with breakfast'; document.querySelector('#composer').requestSubmit()");

  await until("document.querySelector('.prompt pre')?.textContent.includes('127.0.0.1')", 'local network approval');
  await click('.prompt button', 'Allow');
  for (const what of ['x', 'Ada', 'button']) {
    await until(`document.querySelector('.prompt pre')?.textContent.includes(${JSON.stringify(what === 'x' ? 'Secret' : what)})`, `browser approval ${what}`);
    await click('.prompt button', 'Allow');
  }
  await until("document.querySelector('#log').textContent.includes('Your trip note')", 'final reply', 500); // scrolling the board takes a while
  assert.match(textOf('ask_user'), /Old town, with breakfast/);
  assert.match(textOf('browser_open'), /\[0\] field:text "Your name"/);
  assert.match(textOf('browser_type'), /Password fields/);
  assert.match(textOf('browser_click'), /Hello Ada/);
  const picture = results('browser_screenshot')[0][0];
  assert.equal(picture.type, 'image', JSON.stringify(picture).slice(0, 300));
  if (shots) fs.writeFileSync(path.join(shots, 'agent-view.png'), Buffer.from(picture.data, 'base64'));
  const board = results('browser_images')[0];
  assert.match(board[0], /^23 pictures on .*\nThat is the whole page\.\n\n/);
  for (let i = 0; i < 23; i++) assert.ok(board[0].includes(`[${i + 1}] "Pin ${i}" -> ${siteUrl}pin/${i} ${siteUrl}pic${i}`), `picture ${i}`);
  assert.deepEqual(board.slice(1).map((c) => c.type), ['image', 'image'], '20 pictures to a sheet');
  if (shots) board.slice(1).forEach((c, i) => fs.writeFileSync(path.join(shots, `sheet-${i + 1}.jpg`), Buffer.from(c.data, 'base64')));
  assert.match(textOf('browser_images', 1), /^5 pictures on .*\nThe page has more than this\./);
  assert.match(await js("document.querySelector('#st-usage').textContent"), /plan 25% used/);
  assert.equal(await js("document.querySelector('#chat-title').textContent"), 'Plan a weekend in Izmir');
  await shot('4-web');

  await click('.tab', 'Work');
  await until("document.querySelectorAll('.plan li').length === 3", 'plan');
  await shot('5-work');
  await click('.step-head button', 'Screenshot');
  await until("document.querySelector('.output img')?.src.startsWith('library://pictures/') && document.querySelector('.output img').naturalWidth > 0", 'the screenshot is shown from its file');
  const [saved] = await api('chats');
  const chatFile = fs.readFileSync(path.join(lib, '.assistttant/chats', `${saved.id}.json`), 'utf8');
  assert.doesNotMatch(chatFile, /base64/, 'no picture is stored inside the chat file');
  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', ctrlKey: true, bubbles: true }))");
  await js("(() => { const i = document.querySelector('.popup input'); i.value = 'BREAKFAST'; i.dispatchEvent(new Event('input')); })()");
  await until("document.querySelector('.popup .item')?.textContent.includes('Old town')", 'an answer to a question is found');
  await js("(() => { const i = document.querySelector('.popup input'); i.value = 'clock form'; i.dispatchEvent(new Event('input')); })()");
  await until("document.querySelector('.popup .item')?.textContent.includes('checked')", 'a match inside a message');
  await shot('5-search');
  await js("document.querySelector('.popup .item').click()");
  await until("document.querySelector('.msg.found')?.textContent.includes('trip note')", 'the search opens the message');
  await js("document.querySelector('#chat-title').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 900, clientY: 60 }))");
  await until("document.querySelector('.popup .item')?.textContent === 'Open context'", 'the chat menu');
  await click('.popup .item', 'Open context');
  await until("document.querySelector('.context .empty')", 'an empty context tab');
  await click('.toolbar button', 'Add item');
  await js("(() => { const [i, t] = document.querySelectorAll('.card input, .card textarea'); i.value = 'Hotel'; t.value = 'Old town'; t.dispatchEvent(new Event('change', { bubbles: true })); })()");
  await until("document.querySelector('.card .number')?.textContent === '#1'", 'the item is saved');
  await shot('5-context');
  const [item] = await api('context', saved.id);
  assert.equal(item.text, 'Old town');
  assert.equal((await api('saveContext', saved.id, { id: item.id, title: 'Hotel', text: 'z', updated: 'older' })).conflict, true);
  await click('.tab', 'Work');
  assert.equal(await js("fetch('library://pictures/..%2Fchats%2F" + saved.id + ".json').then((r) => r.status, () => 'blocked')"), 'blocked');

  // Sessions: files, branching from a message, finishing, deleting and restoring
  const nodes = () => js("[...document.querySelectorAll('.node')].map((n) => '  '.repeat(n.ariaLevel - 1) + n.innerText.replace(/\\s+/g, ' ').trim())");
  const node = (label) => `[...document.querySelectorAll('.node')].find((n) => n.querySelector('.name').textContent === ${JSON.stringify(label)})`;
  const right = (what) => js(`${what}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }))`);
  const pickMenu = async (label) => { await until(`[...document.querySelectorAll('.popup .item')].some((i) => i.textContent === ${JSON.stringify(label)})`, `menu: ${label}`); await click('.popup .item', label); };
  const typeName = async (name) => { await until("document.querySelector('.dialog input')", 'name dialog'); await js(`document.querySelector('.dialog input').value = ${JSON.stringify(name)}; document.querySelector('.dialog').requestSubmit()`); };
  await click('.tab', 'Sessions');
  await until(node('Files (1)'), 'the files row');
  assert.deepEqual(await nodes(), ['▾ Plan a weekend in Izmir', ' ▸ Files (1)'.replace(' ', '  ')]);
  await js(`${node('Files (1)')}.click()`);
  await until(node('Izmir.md'), 'the file is listed');
  const turns = JSON.parse(fs.readFileSync(script, 'utf8'));
  turns.push([{ tool: 'use_context', input: { numbers: [1] } }, { text: 'Two hotels fit.' }], [{ text: 'Chose Hotel A, 900 TL.' }]);
  fs.writeFileSync(script, JSON.stringify(turns));
  await right("document.querySelector('#log .msg.user')");
  await pickMenu('Branch from here');
  await typeName('Hotels');
  await until("document.querySelector('#chat-title').textContent === 'Hotels'", 'the branch opens');
  await js("document.querySelector('#input').value = 'Which hotels?'; document.querySelector('#composer').requestSubmit()");
  await until("document.querySelector('#log').textContent.includes('Two hotels fit') && document.querySelector('#stop').hidden", 'the branch answers');
  await until(node('Hotels'), 'the branch in the tree');
  await shot('5-sessions');
  assert.deepEqual(await nodes(), ['▾ Plan a weekend in Izmir', '  ▾ Files (1)', '    Izmir.md', '  Hotels']);
  const [hotels] = (await api('chats')).filter((c) => c.title === 'Hotels');
  assert.deepEqual((await api('context', hotels.id)).map((i) => [i.title, i.alsoIn]), [['Hotel', ['Plan a weekend in Izmir']]]);
  await right(node('Hotels'));
  await pickMenu('Finish');
  await until("document.querySelector('#log').textContent.includes('Chose Hotel A, 900 TL')", 'the result is shown');
  await until(`${node('Hotels')}?.classList.contains('dim')`, 'the finished branch is grey');
  assert.equal((await api('context', saved.id)).at(-1).text, 'Chose Hotel A, 900 TL.');
  await right(node('Hotels'));
  await until("document.querySelector('.popup .item')", 'menu');
  await shot('5-sessions-menu');
  await pickMenu('Reopen');
  await until(`${node('Hotels')} && !${node('Hotels')}.classList.contains('dim')`, 'reopened');
  await right(node('Plan a weekend in Izmir'));
  await pickMenu('Delete');
  await until("document.querySelector('.dialog')?.textContent.includes('Only this chat')", 'delete choices');
  await shot('5-sessions-delete');
  await click('.dialog button', 'Also its branch');
  await until(node('Deleted (2)'), 'both are under Deleted');
  assert.equal(await js("document.querySelector('#chat-title').textContent"), 'New chat', 'the open chat was closed');
  assert.deepEqual(await api('chats'), []);
  await js(`${node('Deleted (2)')}.focus(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
  await right(node('Plan a weekend in Izmir'));
  await pickMenu('Restore');
  await until(`${node('Hotels')} && !${node('Deleted (2)')}`, 'restored together');
  // Dragging: to the empty space, back with Undo, onto another chat, and the same from the menu
  const drag = (from, to) => js(`(() => { const data = new DataTransfer(); const a = ${node(from)}; const b = ${to};
    const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
    fire(a, 'dragstart'); const taken = !fire(b, 'dragover'); if (taken) fire(b, 'drop'); fire(a, 'dragend'); return taken; })()`);
  const tree = async () => (await nodes()).filter((n) => !n.includes('Files') && !n.includes('.md'));
  const untilTree = async (...expected) => { for (let i = 0; i < 60; i++) { if (JSON.stringify(await tree()) === JSON.stringify(expected)) return; await sleep(100); } assert.deepEqual(await tree(), expected); };
  const [trip] = (await api('chats')).filter((c) => c.title.startsWith('Plan'));
  assert.equal(await drag('Plan a weekend in Izmir', node('Hotels')), false, 'not under its own branch');
  assert.equal(await drag('Hotels', node('Plan a weekend in Izmir')), false, 'already there');
  assert.equal(await drag('Hotels', "document.querySelector('.tree')"), true);
  await untilTree('Hotels', '▾ Plan a weekend in Izmir');
  assert.deepEqual((await api('context', hotels.id)).map((i) => [i.title, i.alsoIn]), [['Hotel', []], ['Result of "Hotels"', []]], 'it has its own copies');
  await shot('5-sessions-moved');
  await click('.toast button', 'Undo');
  await untilTree('▾ Plan a weekend in Izmir', '  Hotels');
  assert.equal((await api('context', trip.id)).length, 2);
  assert.deepEqual((await api('context', hotels.id))[0].alsoIn, ['Plan a weekend in Izmir']);
  await right(node('Hotels'));
  await pickMenu('Move to...');
  await until("document.querySelector('.popup .item')?.textContent === 'Its own session'", 'where to move it');
  assert.equal(await js("document.querySelectorAll('.popup .item').length"), 1, 'neither itself nor its parent');
  await js("document.querySelector('.popup .item').click()");
  await untilTree('Hotels', '▾ Plan a weekend in Izmir');
  assert.equal(await drag('Plan a weekend in Izmir', node('Hotels')), true);
  await untilTree('▾ Hotels', '  ▾ Plan a weekend in Izmir');
  assert.equal(await drag('Plan a weekend in Izmir', "document.querySelector('.tree')"), true);
  await untilTree('Hotels', '▾ Plan a weekend in Izmir');
  assert.equal(await drag('Hotels', node('Plan a weekend in Izmir')), true);
  await untilTree('▾ Plan a weekend in Izmir', '  Hotels');
  assert.equal((await api('context', trip.id)).length, 2, 'no copies are left after all that');
  assert.equal(await js("[...document.querySelectorAll('.toast button')].length"), 1, 'only the last move offers Undo');

  // The list at the top shows the same tree
  await js("document.querySelector('#chat-title').click()");
  await until("document.querySelectorAll('.popup .item').length === 2", 'the chat list');
  assert.deepEqual(await js("[...document.querySelectorAll('.popup .item')].map((i) => [i.firstChild.textContent, i.style.paddingLeft !== ''])"), [['Plan a weekend in Izmir', false], ['Hotels', true]]);
  await shot('5-chat-list');
  await js("(() => { const i = document.querySelector('.popup input'); i.value = 'hotels'; i.dispatchEvent(new Event('input')); })()");
  await until("/^Plan a weekend in Izmir, /.test(document.querySelector('.popup .item')?.lastChild.textContent)", 'a match names the chats above it');
  await js("document.querySelector('#overlay').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))");

  // A new topic starts its own branch, and Undo brings it back
  await api('settings', { autoBranch: 'auto' });
  await assert.rejects(api('settings', { autoBranch: 'sometimes' }), /Unknown branching option/);
  const more = JSON.parse(fs.readFileSync(script, 'utf8'));
  more.push([{ tool: 'start_branch', input: { title: 'Winter coats' } }, { slow: 'It continues in Winter coats.', delay: 80 }], [{ slow: 'Looking at a great many coats for you right now', delay: 400 }], [{ text: 'Fine, coats here.' }]);
  fs.writeFileSync(script, JSON.stringify(more));
  await js(`${node('Plan a weekend in Izmir')}.click()`);
  await until("document.querySelector('#chat-title').textContent === 'Plan a weekend in Izmir'", 'the parent chat is open');
  await js("document.querySelector('#input').value = 'I also need a winter coat'; document.querySelector('#composer').requestSubmit()");
  await until("document.querySelector('#chat-title').textContent === 'Winter coats'", 'the branch opens by itself');
  await until("document.querySelector('#log').textContent.includes('I also need a winter coat') && document.querySelector('#live-text').textContent.includes('Looking')", 'the message is answered there');
  await untilTree('▾ Plan a weekend in Izmir', '  Hotels', '  Winter coats running');
  await shot('5-auto-branch');
  await js("[...document.querySelectorAll('.toast')].find((t) => t.textContent.includes('new topic')).querySelector('button').click()");
  await until("document.querySelector('#chat-title').textContent === 'Plan a weekend in Izmir' && document.querySelector('#log').textContent.includes('Fine, coats here')", 'answered in the old chat');
  await untilTree('▾ Plan a weekend in Izmir', '  Hotels', '▾ Deleted (1)', '  Winter coats');
  await api('purgeChat', (await api('sessions')).find((c) => c.deleted).id);
  await api('settings', { autoBranch: 'off' });

  await api('deleteChat', hotels.id);
  await api('purgeChat', hotels.id);
  assert.deepEqual((await api('sessions')).map((c) => c.title), ['Plan a weekend in Izmir']);
  await until(`!${node('Hotels')}`, 'gone from the tree');
  await js(`${node('Izmir.md')}.click()`);
  await until("document.querySelector('.doc table')", 'a file opens from the tree');
  await click('.tab.active button', '×');
  await click('.tab', 'Sessions');
  await until(node('Plan a weekend in Izmir'), 'the tree again');
  await js(`${node('Plan a weekend in Izmir')}.click()`);
  await until("document.querySelector('#chat-title').textContent === 'Plan a weekend in Izmir'", 'a click opens the chat');

  await click('.tab', 'Files');
  await until("document.querySelector('#pane')?.textContent.includes('Trips')", 'file list');
  await click('.toolbar button', 'Images');
  await until("document.querySelector('.thumb img')?.naturalWidth > 0", 'thumbnail');
  await click('.toolbar button', 'All');
  await sleep(300);
  await shot('6-files');

  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true }))");
  await js("(() => { const i = document.querySelector('.popup input'); i.value = 'izmir'; i.dispatchEvent(new Event('input')); })()");
  await until("document.querySelector('.popup .item')?.textContent.includes('Izmir')", 'palette result');
  await shot('7-palette');
  await click('.popup .item', 'Izmir');
  await until("document.querySelector('.doc table')", 'note preview');
  await shot('8-note');
  await click('.toolbar button', 'Edit');
  await until("document.querySelector('.editor')", 'editor');
  await js("(() => { const e = document.querySelector('.editor'); e.value += 'Typed here'; e.dispatchEvent(new Event('input')); })()");
  await sleep(1800);
  assert.match(fs.readFileSync(path.join(lib, 'Trips/Izmir.md'), 'utf8'), /Typed here/);

  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true }))");
  await until("document.querySelector('.settings')", 'settings');
  assert.ok(!(await js("document.querySelector('.settings').textContent")).includes('[object'));
  assert.equal(await js("document.querySelectorAll('.settings input[type=password]').length"), 2, 'no API key field, only the Google client');
  assert.match(await js("document.querySelector('.settings').textContent"), /needs no API key/);
  await shot('9-settings');

  fs.writeFileSync(path.join(lib, 'Report.pdf'), await win.webContents.printToPDF({}));
  await api('settings', { theme: 'light' });
  await js("document.documentElement.dataset.theme = 'light'");
  await click('.tab', 'Files');
  await until("document.querySelector('#pane').textContent.includes('Report.pdf')", 'outside change noticed');
  await shot('10-light');
  await js("[...document.querySelectorAll('.file')].find((f) => f.title === 'Report.pdf').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))");
  await sleep(1500);
  await shot('11-pdf');

  assert.equal(await js('document.title'), 'Assistttant CLI', 'content from files and replies must not run');
  await assert.rejects(api('readText', '../data/settings.json'), /Not a library path/);
  await api('syncNow');
  assert.ok(fs.existsSync(path.join(shared, 'Trips/Izmir.md')), 'the note synced');
  assert.equal(fs.readdirSync(path.join(shared, '.assistttant/chats')).length, 1, 'the chat synced');
  await api('settings', { googleClientSecret: 'gcs-test-secret' });
  assert.ok(!fs.readFileSync(path.join(dir, 'data', 'secrets.json'), 'utf8').includes('gcs-test'), 'secrets are encrypted');
  assert.equal(await js("fetch('https://example.com').then(() => 'open', () => 'blocked')"), 'blocked', 'the interface cannot reach the internet itself');
  const unexpected = problems.filter((p) => !/example\.com|Fetch API/.test(p));
  console.log('PASSED', unexpected.length ? `with console messages:\n${unexpected.join('\n')}` : '');
  clearTimeout(watchdog);
  app.exit(0);
} catch (err) {
  await shot('failure');
  console.error('FAILED', err, problems.join('\n'));
  app.exit(1);
} finally {
  site.close();
}
});
