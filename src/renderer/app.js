import { $, ago, ask, attempt, call, closePopup, h, menu, overlayOpen, palette, setOverlayListener, toast } from './util.js';
import { attach, C, initChat, mountWork, newChat, onAgent, openChat, renderWork, showHistory } from './chat.js';
import { ContextTab } from './context.js';
import { DocTab, FilesTab } from './files.js';
import { makeHelpTab, startTour } from './help.js';
import { SessionsTab } from './sessions.js';

let settings; let models; let efforts; let sync; let platform; let version;
const EFFORT_NAMES = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Very high', max: 'Maximum' };

// ---------------------------------------------------------------- tabs

const workTab = { title: 'Work', fixed: true, mount: (pane) => mountWork(pane) };
const tabs = [];
let active = null;

function renderTabs() {
  $('#tabs').replaceChildren(...tabs.map((t) => h('div', { class: `tab${t === active ? ' active' : ''}`, role: 'tab', tabindex: '0', 'aria-selected': String(t === active), title: t.path ?? t.title,
    onmousedown: (e) => { if (e.button === 0 && !e.target.closest('button')) show(t); if (e.button === 1) { e.preventDefault(); close(t); } },
    onkeydown: (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) show(t); } },
  h('span', {}, `${t.dirty ? '* ' : ''}${t.title}`), t.fixed ? null : h('button', { 'aria-label': `Close ${t.title}`, onclick: () => close(t) }, '×'))));
}

function show(tab) {
  if (!tabs.includes(tab)) tabs.push(tab);
  if (active !== tab) {
    active?.hide?.();
    active = tab;
    const pane = h('div', { style: 'display:contents' });
    $('#pane').replaceChildren(pane);
    tab.mount(pane);
  }
  renderTabs();
  layoutWeb();
}

async function close(tab) {
  if (tab.fixed) return;
  if (tab.close && (await tab.close()) === false) return;
  const at = tabs.indexOf(tab);
  if (at < 0) return;
  tabs.splice(at, 1);
  if (tab === active) show(tabs[Math.max(0, at - 1)]); else renderTabs();
}

const app = {
  settings: () => settings,
  modelName: () => models[settings.model],
  syncText,
  renderTabs,
  attach,
  openSettings: () => show(settingsTab),
  change,
  openFile(path, edit) { show(tabs.find((t) => t.path === path) ?? new DocTab(app, path, edit)); },
  openContext(id, title) { show(tabs.find((t) => t.chatId === id) ?? new ContextTab(id, title || 'New chat')); },
  openFileName: () => active?.path ?? '',
  onChats: () => active?.onChats?.(),
  async newNote(folder = 'Notes') {
    const rel = await attempt(() => call('newFile', folder, `Note ${new Date().toLocaleDateString('sv')}.md`));
    if (rel) app.openFile(rel, true);
  },
  onUsage(u) {
    // Claude Code reports how much of the plan's usage windows is used.
    const five = u.limits?.five_hour;
    const week = u.limits?.seven_day;
    const pct = (w) => `${Math.round((w.used ?? 0) * 100)}%`;
    const when = (w) => (w.resetsAt ? new Date(w.resetsAt * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'soon');
    $('#st-usage').textContent = five ? `plan ${pct(five)} used` : '';
    $('#st-usage').title = five
      ? [`5-hour limit: ${pct(five)} used, resets ${when(five)}`, week ? `Weekly limit: ${pct(week)} used, resets ${when(week)}` : '', `Context: ${(u.context ?? 0).toLocaleString()} tokens`].filter(Boolean).join('\n')
      : '';
  },
};

const filesTab = new FilesTab(app);
filesTab.fixed = true;
const sessionsTab = new SessionsTab(app);

// ---------------------------------------------------------------- web tab

const web = { url: '', title: '', loading: false, back: false, forward: false };
const webTab = {
  title: 'Web',
  fixed: true,
  mount(pane) {
    this.address = h('input', { class: 'address', 'aria-label': 'Address or search', placeholder: 'Address or search', value: web.url, onfocus: () => this.address.select() });
    this.back = h('button', { 'aria-label': 'Back', onclick: () => call('webCommand', 'back') }, '←');
    this.forward = h('button', { 'aria-label': 'Forward', onclick: () => call('webCommand', 'forward') }, '→');
    this.reload = h('button', { 'aria-label': 'Reload', onclick: () => call('webCommand', web.loading ? 'stop' : 'reload') }, '↻');
    this.slot = h('div', { id: 'web-slot' }, h('p', { class: 'empty' }, web.url ? '' : 'Enter an address above. Assistttant uses this tab too, so sign in here to sites you want it to work with.'));
    pane.replaceChildren(
      h('form', { class: 'toolbar', onsubmit: (e) => { e.preventDefault(); goWeb(this.address.value); } }, this.back, this.forward, this.reload, this.address,
        h('button', { type: 'button', onclick: () => attempt(async () => { if (web.url) toast(`Saved ${await call('saveLink', { url: web.url, title: web.title })}`); }) }, 'Save link'),
        h('button', { type: 'button', onclick: () => web.url && call('openLink', web.url) }, 'Open outside')),
      this.slot,
    );
    this.update();
    new ResizeObserver(layoutWeb).observe(this.slot);
  },
  update() {
    if (active !== this) return;
    if (document.activeElement !== this.address) this.address.value = web.url;
    this.back.disabled = !web.back;
    this.forward.disabled = !web.forward;
    this.reload.textContent = web.loading ? '×' : '↻';
    if (web.url) this.slot.replaceChildren();
  },
};

function goWeb(text) {
  const value = text.trim();
  if (!value) return;
  const isAddress = /^https?:\/\//i.test(value) || (/^[^\s]+\.[^\s]{2,}$/.test(value) || /^localhost(:\d+)?/.test(value));
  const url = !isAddress ? `https://duckduckgo.com/?q=${encodeURIComponent(value)}` : /^https?:/i.test(value) ? value : `${/^(localhost|127\.)/.test(value) ? 'http' : 'https'}://${value}`;
  show(webTab);
  attempt(() => call('webGo', url));
}

/** The page is a native view drawn above the interface, so it hides while a menu is open. */
function layoutWeb() {
  const visible = active === webTab && web.url && !overlayOpen();
  const r = webTab.slot?.getBoundingClientRect();
  call('webLayout', visible && r?.width ? { x: r.x, y: r.y, width: r.width, height: r.height } : null);
}
setOverlayListener(layoutWeb);
addEventListener('resize', layoutWeb);

// ---------------------------------------------------------------- settings tab

const SHORTCUTS = [['F1', 'Help and questions'], ['Ctrl+Shift+P', 'Commands and files'], ['Ctrl+T', 'New chat'], ['Ctrl+H', 'Search all chats'], ['Ctrl+N', 'New note'], ['Ctrl+Shift+V', 'Save clipboard to library'], ['Ctrl+1 to 9', 'Switch tab'], ['Ctrl+W', 'Close tab'], ['Ctrl+L', 'Go to chat box'], ['Ctrl+,', 'Settings'], ['Ctrl+S', 'Save file'], ['Esc', 'Stop the task']];

const settingsTab = {
  title: 'Settings',
  mount(pane) {
    const set = async (patch, note) => {
      const next = await attempt(() => call('settings', patch));
      if (next) { settings = next; applyTheme(); renderStatus(); if (note) toast(note); }
      this.mount(pane);
    };
    const top = pane.querySelector('.scroll')?.scrollTop ?? 0;
    const row = (label, ...content) => h('div', { class: 'row' }, h('span', {}, label), h('div', {}, content));
    const select = (key, options) => h('select', { 'aria-label': key, onchange: (e) => set({ [key]: e.target.value }) }, options.map(([v, t]) => h('option', { value: v, selected: settings[key] === v }, t)));
    const toggle = (key, text) => h('label', {}, h('input', { type: 'checkbox', checked: settings[key], onchange: (e) => set({ [key]: e.target.checked }) }), ` ${text}`);
    const secret = (key, saved) => {
      const input = h('input', { type: 'password', autocomplete: 'off', 'aria-label': key, placeholder: saved ? 'Saved. Type to replace.' : '' });
      return [input, h('button', { onclick: () => input.value.trim() && set({ [key]: input.value }, 'Saved') }, 'Save'), saved ? h('button', { onclick: () => set({ [key]: '' }) }, 'Remove') : null];
    };
    const link = (href, text) => h('a', { href }, text);

    pane.replaceChildren(h('div', { class: 'scroll' }, h('div', { class: 'settings' },
      h('h2', {}, 'Claude'),
      h('p', {}, "Assistttant CLI works through Claude Code, signed in with your Claude plan, so it needs no API key. Tasks count toward your plan's usage limits, together with claude.ai and Claude Code."),
      settings.claudeFound ? null : h('p', { class: 'warn' }, 'Claude Code was not found. ', link('https://code.claude.com/docs/en/setup', 'Install it'), ', then open a terminal, run "claude" and sign in.'),
      row('Claude Code', h('button', { onclick: () => attempt(async () => toast(await call('testClaude'))) }, 'Test'),
        h('button', { onclick: async () => { const next = await attempt(() => call('chooseClaude')); if (next) { settings = next; this.mount(pane); } } }, 'Choose location'),
        settings.claudePath ? h('button', { onclick: () => set({ claudePath: '' }) }, 'Find automatically') : null),
      settings.claudePath ? h('p', { class: 'dim' }, `Using ${settings.claudePath}`) : null,
      h('p', {}, 'To sign in or switch account, run "claude" in a terminal and type /login.'),
      settings.secretsPersist ? null : h('p', { class: 'warn' }, 'No system keychain was found, so the Google sign-in lasts only until you close Assistttant CLI. On Fedora, set up GNOME Keyring or KWallet.'),
      row('Model', select('model', Object.entries(models))),
      row('Effort', select('effort', efforts.map((e) => [e, EFFORT_NAMES[e]]))),
      h('p', {}, 'Higher effort thinks longer and uses more of your plan.'),
      row('Long chats', toggle('autoRefresh', 'Auto-refresh')),
      h('p', {}, 'When a chat gets long, Claude continues with its context items and latest messages. Nothing is deleted, and this uses less of your plan.'),
      row('New topics', select('autoBranch', [['off', 'Stay in the chat'], ['ask', 'Ask to start a branch'], ['auto', 'Start a branch automatically']])),
      h('p', {}, 'What happens when your message starts a clearly separate topic. A branch keeps long chats short, so it uses less of your plan. Quick side questions always stay in the chat.'),
      row('Approvals', select('permissions', [['ask', 'Ask before risky steps'], ['trust', 'Never ask']])),
      h('p', {}, settings.permissions === 'ask'
        ? 'Assistttant asks before running commands, deleting, reaching files outside the library, or clicking and typing on websites.'
        : 'Assistttant runs commands and deletes files without asking. A malicious web page could take advantage of that.'),

      h('h2', {}, 'Library'),
      row('Folder', h('span', {}, settings.libraryPath), h('button', { onclick: () => attempt(() => call('chooseLibrary')) }, 'Change')),
      h('p', {}, 'Assistttant restarts after a change. Existing files stay where they are.'),

      h('h2', {}, 'Google Drive'),
      row('Account', settings.googleConnected
        ? [h('span', { class: 'ok' }, 'Connected'), h('button', { onclick: async () => { settings = (await attempt(() => call('googleDisconnect'))) ?? settings; this.mount(pane); } }, 'Disconnect')]
        : [h('button', { class: settings.googleConfigured ? 'primary' : '', disabled: !settings.googleConfigured, onclick: async (e) => {
          e.target.textContent = 'Waiting for your browser';
          const next = await attempt(() => call('googleConnect'));
          if (next) { settings = next; toast('Google Drive is connected.'); }
          if (active === settingsTab) this.mount(pane);
        } }, 'Connect')]),
      row('Access', select('driveAccess', [['app', 'Only files Assistttant creates'], ['full', 'All of my Drive']])),
      settings.googleConnected ? h('p', {}, 'Disconnect and connect again after changing access.') : null,
      row('Client ID', secret('googleClientId', settings.googleConfigured)),
      row('Client secret', secret('googleClientSecret', settings.googleConfigured)),
      settings.googleConnected ? null : h('ol', {},
        h('li', {}, 'Create a project in the ', link('https://console.cloud.google.com/projectcreate', 'Google Cloud Console'), ' and turn on the ', link('https://console.cloud.google.com/apis/library/drive.googleapis.com', 'Drive API'), '.'),
        h('li', {}, 'Under ', link('https://console.cloud.google.com/auth/overview', 'Google Auth Platform'), ', fill in the app name, choose External, then choose Publish app. In testing mode Google signs you out every 7 days.'),
        h('li', {}, 'Create an OAuth client of type Desktop app and enter its ID and secret above.'),
        h('li', {}, 'Use the same ID and secret on your other computers.')),

      h('h2', {}, 'Sync'),
      row('Sync through', select('syncMode', [['off', 'Off'], ['drive', 'Google Drive'], ['folder', 'A shared folder']])),
      settings.syncMode === 'folder' ? row('Shared folder', h('span', {}, settings.syncFolder || 'Not chosen'), h('button', { onclick: async () => { settings = (await attempt(() => call('chooseSyncFolder'))) ?? settings; this.mount(pane); } }, 'Choose')) : null,
      settings.syncMode === 'off' ? null : row('Status', h('span', {}, `${syncText()}${sync.message ? `. ${sync.message}` : ''}`), h('button', { onclick: () => call('syncNow') }, 'Sync now')),
      h('p', {}, 'Files, chats, memory and reminders sync. API keys and these settings stay on each computer. A shared folder can be a network drive, a USB drive or a Syncthing folder.'),

      h('h2', {}, 'App'),
      row('Colour scheme', select('theme', [['campbell', 'Campbell'], ['onehalf', 'One Half Dark'], ['light', 'One Half Light']])),
      row('Text size', h('input', { type: 'number', min: '10', max: '24', value: String(settings.fontSize), 'aria-label': 'Text size', onchange: (e) => set({ fontSize: Math.min(24, Math.max(10, Number(e.target.value) || 14)) }) })),
      row('This computer', h('input', { value: settings.deviceName, 'aria-label': 'Computer name', onchange: (e) => e.target.value.trim() && set({ deviceName: e.target.value.trim() }) })),
      row('Global shortcut', h('input', { value: settings.hotkey, 'aria-label': 'Global shortcut', onchange: (e) => set({ hotkey: e.target.value.trim() }) })),
      row('Voice', toggle('speak', 'Read replies aloud')),
      row('Background', toggle('keepInTray', 'Keep running in the tray when closed')),
      platform === 'linux' ? h('p', {}, 'GNOME needs the AppIndicator extension to show tray icons. The global shortcut also brings the window back.') : null,
      row('Start-up', toggle('startAtLogin', 'Start when I sign in')),

      h('h2', {}, 'Keyboard shortcuts'),
      SHORTCUTS.map(([k, t]) => row(k, t)),
      h('p', {}, h('button', { onclick: () => show(helpTab) }, 'Open help'), ` Assistttant ${version}`))));
    pane.querySelector('.scroll').scrollTop = top;
  },
};

// ---------------------------------------------------------------- status bar and theme

function syncText() {
  if (!sync || sync.mode === 'off') return 'Off';
  return { syncing: 'Syncing', ok: `Synced ${sync.last ? ago(sync.last) : ''}`, warning: 'Synced, with a problem', error: 'Not syncing', blocked: 'Paused', off: 'Off' }[sync.state] ?? '';
}

function renderStatus() {
  const s = $('#st-sync');
  const off = sync.mode === 'off';
  s.className = { ok: 'ok', warning: 'warn', error: 'bad', blocked: 'warn' }[sync.state] ?? '';
  s.textContent = off ? 'Sync off' : `${syncText()}${['error', 'blocked', 'warning', 'syncing'].includes(sync.state) && sync.message ? `: ${sync.message}` : ''}`;
  s.title = sync.message || '';
  $('#st-model').textContent = `${models[settings.model]}, ${EFFORT_NAMES[settings.effort].toLowerCase()} effort`;
  $('#st-perm').textContent = settings.permissions === 'ask' ? 'Asks first' : 'Never asks';
  $('#st-perm').className = settings.permissions === 'ask' ? '' : 'warn';
}

function applyTheme() {
  document.documentElement.dataset.theme = settings.theme;
  document.documentElement.style.setProperty('--size', `${settings.fontSize}px`);
  const css = getComputedStyle(document.documentElement);
  window.assistttant.titlebar({ bar: css.getPropertyValue('--bar').trim(), text: css.getPropertyValue('--fg').trim() });
}

async function change(patch) {
  settings = (await attempt(() => call('settings', patch))) ?? settings;
  applyTheme();
  renderStatus();
  if (active === settingsTab) settingsTab.mount($('#pane').firstElementChild);
}

const above = (el, items) => { const r = el.getBoundingClientRect(); menu(items, r.left, r.top - items.length * 34 - 14); };
const tick = (on, text) => `${on ? '• ' : '  '}${text}`;

$('#st-model').onclick = (e) => above(e.currentTarget, [
  ...Object.entries(models).map(([id, name]) => [tick(id === settings.model, name), () => change({ model: id })]),
  null,
  ...efforts.map((x) => [tick(x === settings.effort, `${EFFORT_NAMES[x]} effort`), () => change({ effort: x })]),
]);
$('#st-perm').onclick = (e) => above(e.currentTarget, [
  [tick(settings.permissions === 'ask', 'Ask before risky steps'), () => change({ permissions: 'ask' })],
  [tick(settings.permissions === 'trust', 'Never ask'), async () => { if (await ask('Let Assistttant run commands, delete files and act on websites without asking? A malicious web page could take advantage of that.', { action: 'Never ask' })) change({ permissions: 'trust' }); }],
]);
$('#st-sync').onclick = async () => {
  if (sync.state === 'blocked') {
    if (await ask(`${sync.message} Delete them?`, { action: 'Delete and sync' })) call('syncNow', { allowMassDelete: true });
  } else if (sync.mode === 'off' || sync.state === 'error') show(settingsTab);
  else call('syncNow');
};

// ---------------------------------------------------------------- help

const helpTab = makeHelpTab(app, () => tour());
function tour() {
  startTour({
    app,
    views: { work: () => show(workTab), files: () => show(filesTab), web: () => show(webTab) },
    done: async () => {
      if (active === helpTab) helpTab.mount($('#pane').firstElementChild); else show(helpTab);
      if (!settings.seenTour) await change({ seenTour: true });
    },
  });
}

// ---------------------------------------------------------------- commands

const COMMANDS = [
  ['New chat', newChat, 'Ctrl+T'], ['Search all chats', () => setTimeout(showHistory), 'Ctrl+H'],
  ['Open context of this chat', () => (C.id ? app.openContext(C.id, C.title) : toast('Send a message first. The context belongs to a chat.'))], ['New note', () => app.newNote(), 'Ctrl+N'],
  ['Save clipboard to library', () => filesTab.capture(), 'Ctrl+Shift+V'], ['Open Work', () => show(workTab), 'Ctrl+1'], ['Open Files', () => show(filesTab), 'Ctrl+2'],
  ['Open Web', () => show(webTab), 'Ctrl+3'], ['Open Sessions', () => show(sessionsTab), 'Ctrl+4'], ['Open memory', () => openMemory()], ['Sync now', () => call('syncNow')], ['Settings', () => show(settingsTab), 'Ctrl+,'],
  ['Help and questions', () => show(helpTab), 'F1'], ['Take the tour', () => setTimeout(tour)],
];

async function openMemory() {
  const file = await call('readText', 'Memory.md').catch(() => null);
  if (!file) await attempt(() => call('writeText', 'Memory.md', '# Memory\n\nWhat Assistttant remembers about you. Edit or delete anything here.\n'));
  app.openFile('Memory.md');
}

function showPalette() {
  palette('Type a command or file name', async (query) => {
    const q = query.toLowerCase();
    const commands = COMMANDS.filter(([name]) => name.toLowerCase().includes(q));
    if (!q) return commands;
    const files = (await call('walk')).filter((f) => f.path.toLowerCase().includes(q));
    return [...commands, ...files.map((f) => [f.path, () => app.openFile(f.path), 'file'])];
  });
}

$('#menu-btn').onclick = showPalette;
$('#new-tab').onclick = () => app.newNote();

addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && overlayOpen()) { closePopup(); e.preventDefault(); return; }
  // A dialog or the tour is open: shortcuts would change things behind it.
  if (overlayOpen()) return;
  if (e.key === 'F1') { e.preventDefault(); show(helpTab); return; }
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = `${e.shiftKey ? 'shift+' : ''}${e.key.toLowerCase()}`;
  const action = {
    'shift+p': showPalette, t: newChat, h: showHistory, n: () => app.newNote(), 'shift+v': () => filesTab.capture(), ',': () => show(settingsTab),
    w: () => close(active), l: () => $('#input').focus(), s: () => active.save?.(), tab: () => show(tabs[(tabs.indexOf(active) + 1) % tabs.length]),
    'shift+tab': () => show(tabs[(tabs.indexOf(active) - 1 + tabs.length) % tabs.length]),
  }[key] ?? (/^[1-9]$/.test(e.key) && tabs[Number(e.key) - 1] ? () => show(tabs[Number(e.key) - 1]) : null);
  if (action) { e.preventDefault(); action(); }
});

// Links open in the web tab; hold Ctrl to use the system browser.
document.addEventListener('click', (e) => {
  const a = /** @type {HTMLElement} */ (e.target).closest('a[href]');
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href');
  if (/^https?:/i.test(href)) { if (e.ctrlKey || active === settingsTab || active === helpTab || overlayOpen()) call('openLink', href); else goWeb(href); }
  else if (!/^[a-z]+:/i.test(href) && !href.startsWith('#')) app.openFile(decodeURIComponent(href));
});
// A file dropped outside a drop area must not replace the app.
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => e.preventDefault());

// ---------------------------------------------------------------- chat width

const split = $('#split');
const setWidth = (px) => {
  const w = Math.min(Math.max(px, 280), innerWidth * 0.7);
  document.documentElement.style.setProperty('--chat', `${w}px`);
  localStorage.setItem('chatWidth', String(w));
};
split.addEventListener('pointerdown', (e) => {
  split.setPointerCapture(e.pointerId);
  call('webLayout', null); // the page view would swallow the drag
  const move = (ev) => setWidth(innerWidth - ev.clientX);
  split.addEventListener('pointermove', move);
  split.addEventListener('pointerup', () => { split.removeEventListener('pointermove', move); layoutWeb(); }, { once: true });
});
split.addEventListener('keydown', (e) => {
  const d = { ArrowLeft: 24, ArrowRight: -24 }[e.key];
  if (d) setWidth($('#chat').offsetWidth + d);
});

// ---------------------------------------------------------------- events from the main process

window.assistttant.onEvent((e) => {
  if (e.type === 'agent') { onAgent(e.event); if (['title', 'prompt', 'done'].includes(e.event.type)) app.onChats(); }
  else if (e.type === 'library') active?.onLibrary?.();
  else if (e.type === 'chats') { app.onChats(); if (C.id && !C.running && e.changed.includes(`.assistttant/chats/${C.id}.json`)) openChat(C.id); }
  else if (e.type === 'sync') { sync = e; renderStatus(); }
  else if (e.type === 'web') {
    const hadPage = Boolean(web.url);
    Object.assign(web, e);
    webTab.update();
    if (!hadPage && web.url) layoutWeb();
  } else if (e.type === 'show-web') show(webTab);
  else if (e.type === 'open-file') app.openFile(e.path);
  else if (e.type === 'focus-chat') $('#input').focus();
  else if (e.type === 'toast') toast(e.message, e.sticky);
});

const init = await call('init');
({ settings, models, efforts, sync, platform, version } = init);
Object.assign(web, init.web);
document.body.classList.add(platform);
if (platform !== 'win32') {
  $('#window-buttons').hidden = false;
  for (const b of document.querySelectorAll('[data-win]')) b.addEventListener('click', () => call('window', b.dataset.win));
}
const savedWidth = Number(localStorage.getItem('chatWidth'));
if (savedWidth) setWidth(savedWidth);
applyTheme();
initChat(app);
tabs.push(workTab, filesTab, webTab, sessionsTab);
show(workTab);
renderStatus();
$('#input').focus();
if (!settings.seenTour) tour();
setInterval(() => { renderStatus(); if (!C.messages.length) renderWork(); }, 30_000);
