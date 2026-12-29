import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import {
  app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, net, Notification, protocol, safeStorage, shell, Tray,
} from 'electron';
import { Agent, claudeStatus, EFFORTS, findClaude, MODELS } from './agent.js';
import { McpBridge } from './mcp.js';
import { Browser } from './browser.js';
import { baseId, ChatStore, Reminders } from './chats.js';
import { ContextItems } from './context.js';
import { DriveBackend, Google } from './google.js';
import { extOf, Library, looksBinary, safeName } from './library.js';
import { moved, NAME, OLD_ID, readOldKeys } from './rename.js';
import { Secrets, Settings } from './settings.js';
import { FolderBackend, SyncEngine } from './sync.js';
import { Toolbox, TOOLS } from './tools.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const ICON = path.join(ROOT, 'build', 'icon.png');
const WIN = process.platform === 'win32';

if (process.env.ASSISTTTANT_USER_DATA) app.setPath('userData', path.resolve(process.env.ASSISTTTANT_USER_DATA));
if (process.platform === 'linux') app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal'); // global hotkey on Wayland
app.setAppUserModelId('local.assistttant-cli.desktop');
if (!app.requestSingleInstanceLock()) app.exit();

protocol.registerSchemesAsPrivileged([{ scheme: 'library', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

let win; let tray; let settings; let secrets; let library; let chats; let context; let reminders; let google; let browser; let agent; let engine; let backend;
let quitting = false;

const emit = (event) => { if (win && !win.isDestroyed()) win.webContents.send('event', event); };

// ---------------------------------------------------------------- sync

const sync = { state: 'off', message: '', last: 0, timer: null, dirty: false };

function setSync(patch) {
  Object.assign(sync, patch);
  emit({ type: 'sync', ...syncView() });
}
const syncView = () => ({ mode: settings.get('syncMode'), state: sync.state, message: sync.message, last: sync.last });

function makeBackend() {
  const mode = settings.get('syncMode');
  backend = null;
  if (mode === 'folder' && settings.get('syncFolder')) backend = new FolderBackend(settings.get('syncFolder'));
  if (mode === 'drive' && google.connected) backend = new DriveBackend(google);
  if (mode === 'off') setSync({ state: 'off', message: '' });
  else if (!backend) setSync({ state: 'error', message: mode === 'drive' ? 'Google Drive is not connected' : 'Choose a sync folder in Settings' });
}

async function syncNow({ allowMassDelete = false } = {}) {
  if (!backend) return;
  clearTimeout(sync.timer);
  sync.dirty = false;
  setSync({ state: 'syncing', message: '' });
  try {
    const r = await engine.sync(backend, { allowMassDelete, onProgress: (done, total) => setSync({ message: `${done}/${total}` }) });
    if (r.blocked) {
      setSync({ state: 'blocked', message: `${r.deletions} files would be deleted. Sync is paused until you confirm.` });
      return;
    }
    if (r.changedLocally.length) { emit({ type: 'library' }); emit({ type: 'chats', changed: r.changedLocally }); }
    if (r.changedLocally.some((rel) => rel.startsWith('.assistttant/chats/'))) lightenChats();
    for (const c of r.conflicts) emit({ type: 'toast', message: `Edited on two computers. Both versions kept: ${c}` });
    const issue = r.problems[0];
    setSync({ state: issue ? 'warning' : 'ok', last: Date.now(), message: issue ? `${issue.path}: ${issue.reason}${r.problems.length > 1 ? ` (and ${r.problems.length - 1} more)` : ''}` : '' });
  } catch (err) {
    setSync({ state: 'error', message: err.message });
  }
}

/** Move pictures out of chats written by versions before 0.3, here or on another computer. */
let lightening = false;
async function lightenChats() {
  if (lightening) return;
  lightening = true;
  try {
    for (const id of await chats.heavy()) {
      // Between sync passes only. convert() then keeps the next pass away from the chat.
      while (engine.running) await engine.running.catch(() => {});
      try { if (await chats.convert(id)) touch(); } catch (err) { console.error(`Chat ${id} was left as it is:`, err.message); }
    }
  } finally {
    lightening = false;
  }
}

const moves = []; // for undo, until the app closes

/** Put a chat and its branches under another chat, or on its own as a new session. */
async function moveChat(id, parentId) {
  const chat = await chats.load(id);
  // It has seen all items of its parent but never chose, so on its own it keeps them all.
  const unpicked = !parentId && chat.pick && chat.parent ? await context.list(chat.parent) : [];
  const record = await chats.move(id, parentId);
  if (!record) return false;
  if (unpicked.length && record.from !== record.to) await context.adopt(id, unpicked);
  await context.transfer(record.ids, record.from, record.to);
  moves.push(record);
  treeChanged();
  return true;
}

async function undoMove() {
  const record = moves.at(-1);
  if (!record) throw new Error('There is no move to undo.');
  const ids = await chats.moveBack(record);
  moves.pop();
  await context.transfer(ids, record.to, record.from);
  treeChanged();
}

/** The user did not want a branch that was started automatically: its message is answered in the parent after all. */
async function undoBranch(id) {
  const { from } = await chats.load(id);
  agent.stop(id);
  while (agent.isRunning(id)) await new Promise((ok) => setTimeout(ok, 50));
  await chats.discard(id, true);
  treeChanged();
  return sendMessage({ chatId: from.chat, text: 'Please answer that here instead of in a branch.' });
}

/** Remove chats that were deleted 30 days ago for good. */
async function purge(ids) {
  for (const id of ids) {
    if (chats.open.has(id)) continue;
    await context.forget(id); // first, while the chat still tells its session
    await chats.remove(id);
  }
  if (ids.length) treeChanged();
}

function treeChanged() { emit({ type: 'chats', changed: [] }); touch(); }

function touch() {
  if (!backend) return;
  sync.dirty = true;
  clearTimeout(sync.timer);
  sync.timer = setTimeout(() => syncNow(), 6000);
}

function libraryChanged() { emit({ type: 'library' }); touch(); }

function watchLibrary() {
  let timer;
  try {
    const watcher = fs.watch(library.root, { recursive: true }, (_event, name) => {
      if (String(name).endsWith('.assistttant-tmp')) return;
      clearTimeout(timer);
      timer = setTimeout(libraryChanged, 400);
    });
    watcher.on('error', (err) => console.error('Library watcher stopped:', err.message));
  } catch (err) {
    console.error('Library changes made outside the app will not appear by themselves:', err.message);
  }
}

// ---------------------------------------------------------------- agent wiring

function shrinkImage(buf) {
  const type = buf[0] === 0x89 ? 'image/png' : buf[0] === 0xff ? 'image/jpeg' : buf.subarray(0, 3).toString() === 'GIF' ? 'image/gif' : buf.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : '';
  let image = nativeImage.createFromBuffer(buf);
  if (image.isEmpty()) {
    if (type && buf.length < 3_500_000) return { data: buf, mediaType: type };
    throw new Error('This image format cannot be read, or the file is too large.');
  }
  const { width, height } = image.getSize();
  const max = 1568;
  if (Math.max(width, height) <= max && type && buf.length < 600_000) return { data: buf, mediaType: type };
  if (Math.max(width, height) > max) image = image.resize(width >= height ? { width: max } : { height: max });
  return { data: image.toJPEG(82), mediaType: 'image/jpeg' };
}

async function contextFor({ openFile = '' } = {}) {
  const now = new Date();
  const lines = [
    `Time: ${now.toLocaleString('en-GB', { dateStyle: 'full', timeStyle: 'short' })} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`,
    `Computer: ${settings.get('deviceName')}, ${WIN ? 'Windows' : 'Linux'} ${os.release()}`,
    `Library folder: ${library.root}`,
  ];
  if (settings.get('autoBranch') !== 'off') lines.push('Automatic branching is on.');
  if (openFile) lines.push(`File open in the app: ${openFile}`);
  return lines.join('\n');
}

function notify(title, body, onClick) {
  if (win?.isFocused() || !Notification.isSupported()) return;
  const n = new Notification({ title, body: body.slice(0, 200), icon: ICON });
  n.on('click', () => { showWindow(); onClick?.(); });
  n.show();
}

function onAgentEvent(event) {
  emit({ type: 'agent', event });
  if (event.type === 'prompt' && event.prompt) {
    notify(event.prompt.type === 'question' ? 'Assistttant has a question' : 'Assistttant needs your approval', event.prompt.question ?? `${event.prompt.title}: ${event.prompt.detail}`);
  }
  if (event.type === 'branched') treeChanged();
  if (event.type === 'done' && !event.stopped && !event.failed && !event.branched) notify('Assistttant', 'The task is finished.');
}

async function sendMessage({ chatId, text, attachments = [], openFile = '' }) {
  if (typeof text !== 'string') throw new Error('Invalid message');
  let id = chatId;
  if (!id) {
    const chat = chats.create(settings.get('deviceName'));
    await chats.save(chat);
    id = chat.id;
  }
  const images = [];
  for (const rel of attachments) {
    const { abs } = library.inside(rel);
    if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extOf(abs))) {
      const { data, mediaType } = shrinkImage(await fsp.readFile(abs));
      images.push({ mediaType, data: data.toString('base64') });
    }
  }
  const note = attachments.length ? `\n\n[Attached from the library: ${attachments.join(', ')}]` : '';
  agent.send(id, { text: (text + note).trim(), images, extra: { openFile } }).catch((err) => emit({ type: 'toast', message: err.message }));
  return id;
}

async function undo(chatId, callId) {
  const chat = await chats.load(chatId);
  const record = chat.undo?.[callId];
  if (!record) throw new Error('Nothing to undo');
  if (record.device !== settings.get('deviceName')) throw new Error(`This change was made on ${record.device}. Undo it there.`);
  const { abs } = library.resolve(record.path);
  if (record.backup) {
    await library.backup(abs);
    await library.restore(abs, record.backup);
  } else if (fs.existsSync(abs)) {
    await shell.trashItem(abs);
  }
  delete chat.undo[callId];
  await chats.save(chat);
  libraryChanged();
}

// ---------------------------------------------------------------- IPC

const publicSettings = () => ({
  ...settings.all(),
  claudeFound: Boolean(findClaude(settings.get('claudePath'))),
  googleConfigured: google.configured,
  googleConnected: google.connected,
  secretsPersist: secrets.persistent,
});

async function applySettings(patch) {
  const { googleClientId, googleClientSecret, ...plain } = patch;
  for (const [key, value] of Object.entries({ googleClientId, googleClientSecret })) {
    if (typeof value === 'string') secrets.set(key, value.trim());
  }
  await secrets.flush();
  if (plain.model && !MODELS[plain.model]) throw new Error('Unknown model');
  if (plain.effort && !EFFORTS.includes(plain.effort)) throw new Error('Unknown effort');
  if (plain.autoBranch && !['off', 'ask', 'auto'].includes(plain.autoBranch)) throw new Error('Unknown branching option');
  if (plain.libraryPath) throw new Error('Use chooseLibrary');
  if ('claudePath' in plain && typeof plain.claudePath !== 'string') throw new Error('Invalid Claude Code location');
  if (plain.syncFolder) {
    const rel = path.relative(library.root, plain.syncFolder);
    const back = path.relative(plain.syncFolder, library.root);
    const nested = (r) => !r.startsWith('..') && !path.isAbsolute(r);
    if (nested(rel) || nested(back)) throw new Error('The sync folder and the library must be separate folders.');
  }
  settings.update(plain);
  if ('syncMode' in plain || 'syncFolder' in plain) { makeBackend(); syncNow(); }
  if ('hotkey' in plain) registerHotkey();
  if ('keepInTray' in plain) setupTray();
  if ('startAtLogin' in plain) setStartAtLogin(plain.startAtLogin);
  return publicSettings();
}

const autostartFile = (id) => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', `${id}.desktop`);

/** Versions before 0.7.1 registered themselves under the misspelled name. */
function renameStartAtLogin() {
  if (WIN) {
    if (!moved.settings) return;
    app.setLoginItemSettings({ openAtLogin: false, name: `local.${OLD_ID}.desktop` });
  } else {
    if (!fs.existsSync(autostartFile(OLD_ID))) return;
    fs.rmSync(autostartFile(OLD_ID));
  }
  if (settings.get('startAtLogin')) setStartAtLogin(true);
}

function setStartAtLogin(on) {
  if (WIN) { app.setLoginItemSettings({ openAtLogin: on }); return; }
  const file = autostartFile('assistttant-cli');
  if (!on) { fs.rmSync(file, { force: true }); return; }
  const exec = process.env.APPIMAGE || process.execPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=Assistttant CLI\nExec="${exec}"${app.isPackaged ? '' : ` "${ROOT}"`}\n`);
}

async function pick(options) {
  const r = await dialog.showOpenDialog(win, options);
  return r.canceled ? [] : r.filePaths;
}

const api = {
  init: async () => ({
    settings: publicSettings(), models: Object.fromEntries(Object.entries(MODELS).map(([id, m]) => [id, m.name])), efforts: EFFORTS,
    platform: process.platform, version: app.getVersion(), sync: syncView(), chats: await chats.list(), web: browser.current(),
    fileCount: (await library.walk('')).length,
  }),
  // chats
  chats: () => chats.list(),
  chat: async (id) => {
    // A task that is just starting has not loaded its chat yet. Reading the file now would miss its first events.
    while (agent.isRunning(id) && !chats.open.has(id)) await new Promise((ok) => setTimeout(ok, 5));
    const chat = await chats.load(id);
    return { ...chat, run: agent.state(id) };
  },
  renameChat: async (id, title) => { await chats.rename(id, title); treeChanged(); },
  sessions: async () => (await chats.tree()).map((c) => {
    const run = agent.state(c.id);
    return { ...c, status: run.prompt ? 'waiting for you' : run.running ? 'running' : '' };
  }),
  branchChat: async (id, title, message = -1) => {
    const chat = await chats.branch(id, { title, message, device: settings.get('deviceName') });
    treeChanged();
    return chat.id;
  },
  undoBranch,
  moveChat,
  undoMove,
  finishChat: (id) => agent.finish(id),
  reopenChat: async (id) => { await chats.mark(id, { finished: undefined }); treeChanged(); },
  deleteChat: async (id, withBranches = false) => { const ids = await chats.discard(id, withBranches); treeChanged(); return ids; },
  restoreChat: async (id) => { await chats.restore(id); treeChanged(); },
  purgeChat: async (id) => purge(await chats.deletedWith(id)),
  searchChats: (query) => chats.search(query),
  refreshChat: (id) => agent.refresh(id),
  // context items
  context: async (id) => {
    const titles = new Map((await chats.list()).map((c) => [c.id, c.title]));
    return (await context.list(id)).map(({ chats: users, ...item }) => ({ ...item, alsoIn: users.filter((c) => c !== baseId(id) && titles.has(c)).map((c) => titles.get(c)) }));
  },
  otherContext: async (id) => (await context.others(id)).map(({ n, title, text }) => ({ n, title, text })),
  useContext: async (id, n) => { await context.use(id, [n]); touch(); },
  saveContext: async (id, { id: itemId = '', title, text, updated }) => {
    const now = itemId && (await context.list(id)).find((i) => i.id === itemId);
    if (now && now.updated !== updated) return { conflict: true, item: now };
    const { item } = await context.save(id, { id: itemId, title, text });
    touch();
    return { item };
  },
  removeContext: async (id, itemId) => { await context.remove(id, itemId); touch(); },
  send: sendMessage,
  stop: (id) => agent.stop(id),
  retry: (id) => { agent.retry(id).catch((err) => emit({ type: 'toast', message: err.message })); },
  answer: (id, promptId, reply) => agent.answer(id, promptId, reply),
  undo,
  // library
  list: (p) => library.list(p),
  walk: () => library.walk(''),
  search: (q) => library.search(q),
  readText: async (p) => {
    const { abs } = library.inside(p);
    const stat = await fsp.stat(abs);
    if (stat.size > 5_000_000) return { tooBig: true, mtime: stat.mtimeMs };
    const buf = await fsp.readFile(abs);
    return looksBinary(buf) ? { binary: true, mtime: stat.mtimeMs } : { text: buf.toString('utf8'), mtime: stat.mtimeMs };
  },
  writeText: async (p, text, mtime) => {
    const { abs } = library.inside(p);
    const now = await fsp.stat(abs).catch(() => null);
    if (mtime && now && now.mtimeMs !== mtime) return { conflict: true };
    await library.backup(abs);
    await library.write(abs, text);
    libraryChanged();
    return { mtime: (await fsp.stat(abs)).mtimeMs };
  },
  newFile: async (folder, name) => {
    const r = library.freePath(folder, safeName(name));
    await library.write(r.abs, '');
    libraryChanged();
    return r.rel;
  },
  newFolder: async (folder, name) => {
    const r = library.freePath(folder, safeName(name));
    await fsp.mkdir(r.abs, { recursive: true });
    libraryChanged();
    return r.rel;
  },
  rename: async (p, name) => {
    const from = library.inside(p);
    if (!from.rel) throw new Error('The library itself cannot be renamed here.');
    const to = library.inside(path.posix.join(path.posix.dirname(from.rel), safeName(name)));
    if (fs.existsSync(to.abs) && to.rel.toLowerCase() !== from.rel.toLowerCase()) throw new Error(`${to.rel} already exists.`);
    await fsp.rename(from.abs, to.abs);
    libraryChanged();
    return to.rel;
  },
  move: async (p, folder) => {
    const from = library.inside(p);
    if (!from.rel) throw new Error('The library itself cannot be moved.');
    const to = library.inside(path.posix.join(folder || '.', path.posix.basename(from.rel)));
    if (`${to.rel}/`.startsWith(`${from.rel}/`)) throw new Error('A folder cannot be moved into itself.');
    if (fs.existsSync(to.abs)) throw new Error(`${to.rel} already exists.`);
    await fsp.rename(from.abs, to.abs);
    libraryChanged();
  },
  trash: async (p) => {
    const r = library.inside(p);
    if (!r.rel) throw new Error('The library itself cannot be deleted.');
    await library.backup(r.abs);
    await shell.trashItem(r.abs);
    libraryChanged();
  },
  addPaths: async (paths, folder) => {
    const added = await library.addFiles(paths, folder);
    libraryChanged();
    return added;
  },
  pickFiles: async (folder) => {
    const paths = await pick({ properties: ['openFile', 'multiSelections'] });
    const added = await library.addFiles(paths, folder);
    if (added.length) libraryChanged();
    return added;
  },
  addData: async (name, data, folder) => {
    const r = library.freePath(folder || 'Inbox', safeName(name));
    await library.write(r.abs, Buffer.from(data));
    libraryChanged();
    return r.rel;
  },
  /** Save whatever is on the clipboard: an image, a link or text. */
  capture: async (folder) => {
    let image = null;
    for (const item of await clipboard.read()) {
      if (item.types.includes('image/png')) image = Buffer.from(await (await item.getType('image/png')).arrayBuffer());
    }
    const text = (await clipboard.readText()).trim();
    const stamp = new Date().toLocaleString('sv').replace(/:/g, '.').slice(0, 16);
    let rel;
    if (image?.length) {
      const r = library.freePath(folder || 'Images', `Clipboard ${stamp}.png`);
      await library.write(r.abs, image);
      rel = r.rel;
    } else if (/^https?:\/\/\S+$/i.test(text)) {
      rel = await library.saveLink({ url: text, title: '', folder: folder || 'Links' });
    } else if (text) {
      const r = library.freePath(folder || 'Notes', `${safeName(text.split('\n')[0].slice(0, 50))}.md`);
      await library.write(r.abs, text);
      rel = r.rel;
    } else throw new Error('The clipboard is empty.');
    libraryChanged();
    return rel;
  },
  saveLink: async (link) => { const rel = await library.saveLink(link); libraryChanged(); return rel; },
  openExternal: async (p) => {
    const { abs } = library.inside(p);
    // Opening these would run them.
    if (/\.(exe|msi|bat|cmd|com|scr|ps1|vbs|vbe|js|jse|wsf|hta|lnk|reg|cpl|jar|desktop|sh|appimage|run)$/i.test(abs)) {
      const { response } = await dialog.showMessageBox(win, { type: 'warning', message: `${path.basename(abs)} is a program or script. Run it?`, buttons: ['Cancel', 'Run'], defaultId: 0, cancelId: 0 });
      if (response !== 1) return;
    }
    const err = await shell.openPath(abs);
    if (err) throw new Error(err);
  },
  reveal: (p) => shell.showItemInFolder(library.inside(p).abs),
  // web tab
  webGo: (url) => browser.go(url),
  webCommand: (name) => browser.command(name),
  webLayout: (bounds) => browser.layout(bounds),
  openLink: (url) => { if (/^https?:/i.test(url)) return shell.openExternal(url); },
  // settings
  settings: applySettings,
  testClaude: async () => {
    const r = claudeStatus(findClaude(settings.get('claudePath')));
    if (!r.ok) throw new Error(r.message);
    return r.message;
  },
  chooseClaude: async () => {
    const [file] = await pick({ properties: ['openFile'], title: 'Where is Claude Code (the claude program)?' });
    return file ? applySettings({ claudePath: file }) : publicSettings();
  },
  chooseLibrary: async () => {
    const [dir] = await pick({ properties: ['openDirectory', 'createDirectory'], defaultPath: library.root });
    if (!dir || dir === library.root) return;
    settings.update({ libraryPath: dir });
    app.relaunch();
    quit();
  },
  chooseSyncFolder: async () => {
    const [dir] = await pick({ properties: ['openDirectory', 'createDirectory'] });
    return dir ? applySettings({ syncFolder: dir, syncMode: 'folder' }) : publicSettings();
  },
  googleConnect: async () => {
    await google.connect(settings.get('driveAccess'));
    makeBackend();
    syncNow();
    showWindow();
    return publicSettings();
  },
  googleDisconnect: async () => { await google.disconnect(); makeBackend(); return publicSettings(); },
  syncNow: (options) => syncNow(options),
  window: (action) => {
    if (action === 'minimize') win.minimize();
    if (action === 'maximize') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
    if (action === 'close') win.close();
  },
};

ipcMain.handle('api', async (event, name, ...args) => {
  // Only the app's own page may call this, never web content.
  if (event.sender !== win?.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('Not allowed');
  if (!Object.hasOwn(api, name)) throw new Error(`Unknown call: ${name}`);
  try {
    return { ok: await api[name](...args) };
  } catch (err) {
    return { error: err.message || String(err) };
  }
});
ipcMain.on('titlebar', (event, colors) => {
  if (event.sender === win?.webContents && WIN) win.setTitleBarOverlay({ color: colors.bar, symbolColor: colors.text, height: 40 });
});

// ---------------------------------------------------------------- window

async function serveLibrary(request) {
  try {
    const url = new URL(request.url);
    const name = decodeURIComponent(url.pathname).slice(1);
    const abs = url.hostname === 'pictures' ? chats.picturePath(name) : library.inside(name).abs;
    const stat = await fsp.stat(abs);
    if (!stat.isFile()) return new Response('Not found', { status: 404 });
    if (['html', 'htm', 'svg'].includes(extOf(abs))) {
      // Saved pages render, but cannot reach the app or the rest of the library.
      return new Response(/** @type {any} */ (Readable.toWeb(fs.createReadStream(abs))), {
        headers: {
          'content-type': extOf(abs) === 'svg' ? 'image/svg+xml' : 'text/html; charset=utf-8',
          'content-security-policy': "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline' https:; img-src data: https:; font-src data: https:; script-src 'unsafe-inline'; media-src data: https:",
        },
      });
    }
    return net.fetch(pathToFileURL(abs).href, { headers: request.headers, bypassCustomProtocolHandlers: true });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320, height: 840, minWidth: 720, minHeight: 480, show: false, backgroundColor: '#0c0c0c', icon: ICON, title: 'Assistttant CLI',
    ...(WIN ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#1f1f1f', symbolColor: '#cccccc', height: 40 } } : { frame: false }),
    webPreferences: { preload: path.join(HERE, '..', 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, plugins: true },
  });
  win.once('ready-to-show', () => win.show());
  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.session.setPermissionRequestHandler((_wc, permission, done) => done(permission === 'clipboard-sanitized-write'));
  wc.on('context-menu', (_event, p) => {
    if (!p.isEditable && !p.selectionText) return;
    Menu.buildFromTemplate(p.isEditable ? [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' }, { role: 'selectAll' }] : [{ role: 'copy' }]).popup({ window: win });
  });
  win.on('maximize', () => emit({ type: 'maximized', on: true }));
  win.on('unmaximize', () => emit({ type: 'maximized', on: false }));
  win.on('focus', () => { if (backend && Date.now() - sync.last > 30_000) syncNow(); });
  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (settings.get('keepInTray')) win.hide();
    else quit();
  });
  win.loadFile(path.join(HERE, '..', 'renderer', 'index.html'));
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function registerHotkey() {
  globalShortcut.unregisterAll();
  const key = settings.get('hotkey');
  if (!key) return;
  let ok = false;
  try { ok = globalShortcut.register(key, () => { if (win.isVisible() && win.isFocused()) win.minimize(); else { showWindow(); emit({ type: 'focus-chat' }); } }); } catch { /* not a valid shortcut */ }
  if (!ok) emit({ type: 'toast', message: `The shortcut ${key} is not available. Choose another in Settings.` });
}

function setupTray() {
  tray?.destroy();
  tray = null;
  if (!settings.get('keepInTray')) return;
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 32 }));
  tray.setToolTip('Assistttant CLI');
  tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open Assistttant', click: showWindow }, { label: 'Sync now', click: () => syncNow() }, { type: 'separator' }, { label: 'Quit', click: quit }]));
  tray.on('click', showWindow);
}

async function checkReminders() {
  for (const r of await reminders.list()) {
    if (new Date(r.at).getTime() > Date.now()) continue;
    await reminders.remove(r.id);
    emit({ type: 'toast', message: `Reminder: ${r.text}`, sticky: true });
    if (Notification.isSupported()) new Notification({ title: 'Reminder', body: r.text, icon: ICON }).show();
    touch();
  }
}

/** Stop tasks, send unsynced changes (20 seconds at most), then exit. */
async function quit() {
  if (quitting) return;
  quitting = true;
  win?.hide();
  agent.stopAll();
  const limit = new Promise((ok) => setTimeout(ok, 20_000));
  while (agent.runs.size && (await Promise.race([limit.then(() => false), new Promise((ok) => setTimeout(() => ok(true), 100))])));
  if (backend && sync.dirty) await Promise.race([syncNow(), limit]);
  await secrets.flush();
  app.exit(0);
}

app.on('second-instance', showWindow);
app.on('before-quit', (event) => { if (!quitting) { event.preventDefault(); quit(); } });
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  const data = app.getPath('userData');
  settings = new Settings(data);
  secrets = await new Secrets(data, {
    available: async () => (await safeStorage.isAsyncEncryptionAvailable()) && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
    encrypt: (s) => safeStorage.encryptStringAsync(s),
    decrypt: async (b) => (await safeStorage.decryptStringAsync(b)).result,
  }).load();
  if (process.platform === 'linux' && secrets.persistent && Object.keys(secrets.unreadable).length) {
    const plain = await readOldKeys(secrets.unreadable, app.isPackaged ? [] : [ROOT]);
    for (const [key, value] of Object.entries(plain)) secrets.set(key, value);
    await secrets.flush();
  }
  if (!process.env.ASSISTTTANT_USER_DATA) renameStartAtLogin();
  try {
    library = new Library(settings.get('libraryPath'), path.join(data, 'history'));
  } catch (err) {
    const fallback = path.join(os.homedir(), NAME);
    dialog.showErrorBox('Library folder is not available', `${settings.get('libraryPath')}\n${err.message}\n\nUsing ${fallback} for now. Your setting is unchanged.`);
    library = new Library(fallback, path.join(data, 'history'));
  }
  chats = new ChatStore(library);
  context = new ContextItems(library, (id) => chats.sessionOf(id));
  reminders = new Reminders(library);
  google = new Google({ secrets, openExternal: (url) => shell.openExternal(url) });
  protocol.handle('library', serveLibrary);
  createWindow();
  browser = new Browser({ window: win, library: () => library, emit, isRunning: (id) => agent.isRunning(id), libraryChanged });
  const toolbox = new Toolbox({
    library: () => library, chats: () => chats, context: () => context, google, browser, reminders, shrinkImage, libraryChanged,
    trash: (abs) => shell.trashItem(abs),
    openFile: (rel) => emit({ type: 'open-file', path: rel }),
  });
  const bridge = new McpBridge(TOOLS);
  await bridge.start();
  agent = new Agent({
    chats: () => chats, settings: () => settings.all(), toolbox, context: contextFor, emit: onAgentEvent,
    items: (id) => context.list(id), others: (id) => context.others(id), family: (id) => chats.family(id), result: (...args) => context.result(...args), memory: () => fsp.readFile(path.join(library.root, 'Memory.md'), 'utf8').catch(() => ''),
    bridge, claude: (custom) => findClaude(custom), cwd: () => library.root,
    saved: treeChanged,
  });
  engine = new SyncEngine({ library, stateFile: path.join(data, 'sync-state.json'), device: settings.get('deviceName'), isBusy: (rel) => chats.isBusy(rel), pictureUse: (leaving) => chats.pictureUse(leaving) });
  makeBackend();
  const purgeExpired = async () => purge(await chats.expired());
  syncNow().then(lightenChats).then(purgeExpired).catch((err) => console.error(err));
  setInterval(() => purgeExpired().catch((err) => console.error(err)), 6 * 3_600_000);
  watchLibrary();
  setupTray();
  win.webContents.once('did-finish-load', registerHotkey);
  setInterval(() => syncNow(), 60_000);
  setInterval(() => checkReminders().catch((err) => console.error(err)), 15_000);
  library.pruneHistory().catch(() => {});
});
