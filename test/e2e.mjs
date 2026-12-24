// Drives the real app against the mock Claude server. Run with: npm run test:e2e
// Set ASSISTTTANT_SHOTS to a folder to keep screenshots.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow } from 'electron';
import { mockClaude } from './mock-claude.js';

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

const site = http.createServer((_q, r) => {
  r.setHeader('content-type', 'text/html');
  r.end('<title>Form page</title><body style="font-family:sans-serif"><h1>Test form</h1><input placeholder="Your name" id=n><input type=password placeholder=Secret><button onclick="document.title=\'Hello \'+n.value;out.innerText=\'Hello \'+n.value">Greet</button><p id=out></p>');
});
await new Promise((ok) => site.listen(0, '127.0.0.1', () => ok()));
const siteUrl = `http://127.0.0.1:${/** @type {any} */ (site.address()).port}/`;

const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const turn = (...content) => ({ content, stop_reason: 'tool_use', delay: 5 });
const lastResults = (body) => body.messages.at(-1).content.filter((b) => b.type === 'tool_result');
const seen = {};
const mock = await mockClaude([
  turn({ type: 'thinking', thinking: 'I will plan the trip note, then check the clock.' },
    use('p1', 'update_plan', { steps: [{ text: 'Write the trip note', status: 'doing' }, { text: 'Check the clock', status: 'todo' }, { text: 'Ask about the hotel', status: 'todo' }] }),
    use('w1', 'write_file', { path: 'Trips/Izmir.md', content: '# Izmir weekend\n\n| Day | Plan |\n|---|---|\n| Sat | Kemeralti |\n\n<img src=x onerror="document.title=\'pwned\'">\n' }),
    use('r1', 'run_command', { command: 'echo "it is time"', purpose: 'Check the clock' })),
  turn(use('p2', 'update_plan', { steps: [{ text: 'Write the trip note', status: 'done' }, { text: 'Check the clock', status: 'done' }, { text: 'Ask about the hotel', status: 'doing' }] }),
    use('q1', 'ask_user', { question: 'Which kind of hotel do you want?', options: ['Near the sea', 'Old town'] })),
  (body) => { seen.answer = lastResults(body)[1].content; return turn(use('b1', 'browser_open', { url: siteUrl })); },
  (body) => { seen.page = lastResults(body)[0].content; return turn(use('b2', 'browser_type', { ref: 1, text: 'x' }), use('b3', 'browser_type', { ref: 0, text: 'Ada' })); },
  (body) => { seen.typed = lastResults(body); return turn(use('b4', 'browser_click', { ref: 2, purpose: 'Greet' })); },
  (body) => { seen.clicked = lastResults(body)[0].content; return turn(use('b5', 'browser_screenshot', {})); },
  (body) => { seen.shot = lastResults(body)[0]; return { content: [{ type: 'text', text: 'Your trip note is in **Trips/Izmir.md**.\n\nI also opened the test form and checked `the clock`. <script>document.title="pwned"</script>' }], stop_reason: 'end_turn', delay: 5 }; },
]);

Object.assign(process.env, { ASSISTTTANT_USER_DATA: path.join(dir, 'data'), ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: mock.url });
const watchdog = setTimeout(() => { console.error('FAILED: timed out'); app.exit(1); }, 50_000);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

await import('../src/main/main.js');
// Electron emits "ready" only after this module has finished loading, so the run cannot be awaited here.
app.whenReady().then(async () => {
while (!BrowserWindow.getAllWindows().length) await sleep(50);
const win = BrowserWindow.getAllWindows()[0];
const problems = [];
win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') problems.push(e.message); });

const js = (code) => win.webContents.executeJavaScript(code);
const until = async (code, what = code) => {
  for (let i = 0; i < 150; i++) { if (await js(`Boolean(${code})`).catch(() => false)) return; await sleep(100); }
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
  await until("document.querySelector('#log').textContent.includes('Your trip note')", 'final reply');
  assert.match(seen.answer, /Old town, with breakfast/);
  assert.match(seen.page, /\[0\] field:text "Your name"/);
  assert.match(seen.typed[0].content, /Password fields/);
  assert.match(seen.clicked, /Hello Ada/);
  assert.equal(seen.shot.content[0].type, 'image', JSON.stringify(seen.shot).slice(0, 300));
  if (shots) fs.writeFileSync(path.join(shots, 'agent-view.png'), Buffer.from(seen.shot.content[0].source.data, 'base64'));
  assert.equal(await js("document.querySelector('#chat-title').textContent"), 'Plan a weekend in Izmir');
  await shot('4-web');

  await click('.tab', 'Work');
  await until("document.querySelectorAll('.plan li').length === 3", 'plan');
  await shot('5-work');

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
  assert.equal(await js("document.querySelectorAll('.settings input[type=password]').length"), 3);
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

  assert.equal(await js('document.title'), 'Assistttant', 'content from files and replies must not run');
  await assert.rejects(api('readText', '../data/settings.json'), /Not a library path/);
  await api('syncNow');
  assert.ok(fs.existsSync(path.join(shared, 'Trips/Izmir.md')), 'the note synced');
  assert.equal(fs.readdirSync(path.join(shared, '.assistttant/chats')).length, 1, 'the chat synced');
  await api('settings', { anthropicKey: 'sk-test-secret' });
  assert.ok(!fs.readFileSync(path.join(dir, 'data', 'secrets.json'), 'utf8').includes('sk-test'), 'keys are encrypted');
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
  mock.close();
  site.close();
}
});
