import { ask, attempt, bytes, call, h, libraryUrl, markdown, menu, toast } from './util.js';
import { importFiles } from './chat.js';

const PAGE = 'M6 2.5h8l4.5 4.5v14.5H6zM14 2.5V7h4.5';
const ICONS = {
  folder: 'M2.5 19.5v-15h7l2 2.5h10v12.5z',
  note: `${PAGE}M9 11.5h6.5M9 14.5h6.5M9 17.5h4`,
  pdf: `${PAGE}M9 17.5v-6h2a1.7 1.7 0 0 1 0 3.5H9`,
  code: `${PAGE}M10.5 11.5l-2 2.5 2 2.5M14 11.5l2 2.5-2 2.5`,
  file: PAGE,
  image: 'M3 4.5h18v15H3zM3 16l5-5 4.5 4.5 3-3L21 17M15.5 8.5h.01',
  audio: 'M9 17.5V5l10-2v12.5M9 17.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM19 15.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z',
  video: 'M3 5h18v14H3zM10 9l5 3-5 3z',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.300l-1 1M14 10a4 4 0 0 0-5.700 0l-3 3A4 4 0 0 0 11 18.700l1-1',
  web: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18',
};
function icon(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(ns, 'path');
  shape.setAttribute('d', ICONS[kind] ?? ICONS.file);
  svg.append(shape);
  return svg;
}
const FILTERS = [['All', null], ['Images', ['image']], ['Notes', ['note']], ['Links', ['link']], ['Documents', ['pdf', 'web', 'code', 'file']], ['Media', ['audio', 'video']]];

/** The library browser tab. */
export class FilesTab {
  constructor(app) {
    this.app = app;
    this.title = 'Files';
    this.folder = '';
    this.query = '';
    this.filter = 0;
    this.grid = localStorage.getItem('filesView') !== 'list';
    this.selected = null;
  }

  async mount(pane) {
    this.pane = pane;
    this.search = h('input', { placeholder: 'Search files and text', 'aria-label': 'Search files and text', value: this.query, oninput: () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { this.query = this.search.value; this.refresh(); }, 180);
    } });
    this.crumbs = h('div', { class: 'crumbs' });
    this.filters = h('div', {});
    this.list = h('div', { class: 'scroll' });
    this.list.addEventListener('contextmenu', (e) => { if (e.target === this.list) { e.preventDefault(); this.folderMenu(e.clientX, e.clientY); } });
    this.list.addEventListener('dragover', (e) => { e.preventDefault(); this.list.classList.add('dropping'); });
    this.list.addEventListener('dragleave', (e) => { if (!this.list.contains(e.relatedTarget)) this.list.classList.remove('dropping'); });
    this.list.addEventListener('drop', (e) => this.drop(e));
    pane.replaceChildren(
      h('div', { class: 'toolbar' }, this.crumbs, h('span', { class: 'grow' }), this.search,
        h('button', { title: 'New note, folder or link', onclick: (e) => { const r = e.currentTarget.getBoundingClientRect(); this.folderMenu(r.left, r.bottom + 4); } }, 'Add', h('i', { class: 'down' })),
        h('button', { title: 'Save an image, link or text from the clipboard (Ctrl+Shift+V)', onclick: () => this.capture() }, 'Paste'),
        h('button', { onclick: (e) => { this.grid = !this.grid; e.currentTarget.textContent = this.grid ? 'List view' : 'Grid view'; localStorage.setItem('filesView', this.grid ? 'grid' : 'list'); this.refresh(); } }, this.grid ? 'List view' : 'Grid view')),
      h('div', { class: 'toolbar' }, this.filters),
      this.list,
    );
    await this.refresh();
  }

  async refresh() {
    if (!this.list?.isConnected) return;
    const turn = (this.turn = (this.turn ?? 0) + 1);
    const kinds = FILTERS[this.filter][1];
    let items;
    try {
      items = this.query ? await call('search', this.query) : kinds ? await call('walk') : await call('list', this.folder);
    } catch (err) {
      if (this.folder) { this.folder = ''; return this.refresh(); } // the folder was moved or deleted
      toast(err.message);
      return;
    }
    if (turn !== this.turn) return;
    if (kinds) items = items.filter((i) => kinds.includes(i.kind));
    const parts = this.folder ? this.folder.split('/') : [];
    this.crumbs.replaceChildren(...['Library', ...parts].flatMap((name, i) => [i ? h('span', { class: 'dim' }, '/') : '', h('button', { onclick: () => this.go(parts.slice(0, i).join('/')) }, name)]));
    this.filters.replaceChildren(...FILTERS.map(([name], i) => h('button', { 'aria-pressed': String(i === this.filter), onclick: () => { this.filter = i; this.refresh(); } }, name)));
    this.list.className = `scroll files ${this.grid ? 'grid' : 'rows'}`;
    this.list.replaceChildren(...items.slice(0, 1000).map((i) => this.item(i, Boolean(this.query || kinds))));
    if (!items.length) {
      this.list.className = 'scroll';
      this.list.replaceChildren(h('p', { class: 'empty' }, this.query ? 'No files match this search.' : 'Nothing here yet. Drop files, images or links here, or paste with Ctrl+Shift+V.'));
    }
  }

  item(i, showPath) {
    const el = h('button', {
      class: `file ${i.kind}${this.selected === i.path ? ' selected' : ''}`, title: i.path, draggable: true,
      onclick: () => { this.selected = i.path; this.list.querySelector('.selected')?.classList.remove('selected'); el.classList.add('selected'); },
      ondblclick: () => this.open(i),
      onkeydown: (e) => {
        if (e.key === 'Enter') { e.preventDefault(); this.open(i); }
        if (e.key === 'Delete') this.trash(i);
        if (e.key === 'F2') this.rename(i);
        const move = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: this.grid ? Math.max(1, Math.floor(this.list.clientWidth / 146)) : 1, ArrowUp: this.grid ? -Math.max(1, Math.floor(this.list.clientWidth / 146)) : -1 }[e.key];
        if (move) { e.preventDefault(); const all = [...this.list.querySelectorAll('.file')]; all[all.indexOf(el) + move]?.focus(); }
      },
      oncontextmenu: (e) => { e.preventDefault(); this.itemMenu(i, e.clientX, e.clientY); },
      ondragstart: (e) => { e.dataTransfer.setData('application/x-assistttant-path', i.path); },
    },
    h('div', { class: 'thumb' }, i.kind === 'image' && this.grid ? h('img', { src: `${libraryUrl(i.path)}?${Math.round(i.mtime)}`, loading: 'lazy', alt: '' }) : icon(i.kind)),
    h('div', { class: 'name' }, showPath && !this.grid ? i.path : i.name.replace(/\.url$/, '')),
    h('div', { class: 'meta' }, i.dir ? '' : bytes(i.size)),
    i.line ? h('div', { class: 'hit' }, i.line) : null);
    if (i.dir) {
      el.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); el.classList.add('dropping'); });
      el.addEventListener('dragleave', () => el.classList.remove('dropping'));
      el.addEventListener('drop', (e) => { e.stopPropagation(); this.drop(e, i.path); });
    }
    return el;
  }

  go(folder) { this.folder = folder; this.query = ''; this.search.value = ''; this.filter = 0; this.refresh(); }
  open(i) { if (i.dir) this.go(i.path); else this.app.openFile(i.path); }

  async drop(e, folder = this.folder) {
    e.preventDefault();
    this.list.classList.remove('dropping');
    const own = e.dataTransfer.getData('application/x-assistttant-path');
    const files = [...e.dataTransfer.files];
    const link = e.dataTransfer.getData('text/uri-list').split('\n').find((l) => /^https?:/i.test(l));
    const text = e.dataTransfer.getData('text/plain');
    await attempt(async () => {
      if (own) {
        const name = own.split('/').pop();
        if ((folder ? `${folder}/${name}` : name) !== own) await call('move', own, folder);
      } else if (files.length) await importFiles(files, folder);
      else if (link) await call('saveLink', { url: link.trim(), title: '', folder });
      else if (text) await call('writeText', await call('newFile', folder, `${text.split('\n')[0].slice(0, 50)}.md`), text);
    });
    this.refresh();
  }

  async capture() {
    const rel = await attempt(() => call('capture', this.query || this.filter ? '' : this.folder));
    if (rel) { this.selected = rel; toast(`Saved ${rel}`); this.refresh(); }
  }

  folderMenu(x, y) {
    menu([
      ['New note', () => this.app.newNote(this.folder), 'Ctrl+N'],
      ['New folder', async () => { const name = await ask('Folder name', { value: '', action: 'Create' }); if (name) await attempt(() => call('newFolder', this.folder, name)); this.refresh(); }],
      ['Save link', async () => {
        const url = await ask('Web address', { value: '', action: 'Save' });
        if (url) await attempt(() => call('saveLink', { url: /^[a-z]+:/i.test(url) ? url : `https://${url}`, title: '', folder: this.folder }));
        this.refresh();
      }],
      ['Add files', async () => { await attempt(() => call('pickFiles', this.folder)); this.refresh(); }],
      ['Paste from clipboard', () => this.capture(), 'Ctrl+Shift+V'],
    ], x, y);
  }

  itemMenu(i, x, y) {
    menu([
      ['Open', () => this.open(i)],
      ...(i.dir ? [] : [['Open with default app', () => attempt(() => call('openExternal', i.path))], ['Attach to chat', () => this.app.attach([i.path])]]),
      ['Show in system file manager', () => attempt(() => call('reveal', i.path))],
      null,
      ['Rename', () => this.rename(i), 'F2'],
      ['Move to trash', () => this.trash(i), 'Del'],
    ], x, y);
  }

  async rename(i) {
    const name = await ask('New name', { value: i.name, action: 'Rename' });
    if (name && name !== i.name) await attempt(() => call('rename', i.path, name));
    this.refresh();
  }

  async trash(i) {
    if (await ask(`Move "${i.name}" to the trash?`, { action: 'Move to trash' })) await attempt(() => call('trash', i.path));
    this.refresh();
  }

  onLibrary() { this.refresh(); }
}

/** One open file: editor for text, viewer for everything else. */
export class DocTab {
  constructor(app, path, edit = false) {
    this.app = app;
    this.path = path;
    this.title = path.split('/').pop();
    this.ext = this.title.includes('.') ? this.title.split('.').pop().toLowerCase() : '';
    this.editing = edit;
    this.text = null;
    this.dirty = false;
  }

  get folder() { return this.path.split('/').slice(0, -1).join('/'); }
  has(...list) { return list.includes(this.ext); }

  async mount(pane) {
    this.pane = pane;
    const actions = h('div', { class: 'toolbar' }, h('span', { class: 'dim' }, this.path), h('span', { class: 'grow' }));
    const button = (label, action) => { const b = h('button', { onclick: action }, label); actions.append(b); return b; };
    const media = libraryUrl(this.path);
    let body;
    if (this.has('png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico')) body = h('div', { class: 'viewer' }, h('img', { src: media, alt: this.title }));
    else if (this.has('mp4', 'webm', 'mov', 'mkv')) body = h('div', { class: 'viewer' }, h('video', { src: media, controls: true }));
    else if (this.has('mp3', 'wav', 'ogg', 'flac', 'm4a')) body = h('div', { class: 'viewer' }, h('audio', { src: media, controls: true }));
    else if (this.has('pdf')) body = h('iframe', { class: 'frame', src: media, title: this.title });
    else {
      if (this.text === null || !this.dirty) {
        let file;
        try { file = await call('readText', this.path); } catch (err) { file = { missing: err.message }; }
        if (this.pane !== pane || !pane.isConnected) return;
        this.mtime = file.mtime;
        this.text = file.text ?? null;
        this.problem = file.missing ? 'This file no longer exists.' : file.binary ? 'This type of file has no preview.' : file.tooBig ? 'This file is too large to edit here.' : '';
      }
      if (this.problem) body = h('div', { class: 'scroll' }, h('p', { class: 'empty' }, this.problem));
      else if (this.has('url')) body = this.link();
      else if (this.has('html', 'htm') && !this.editing) body = h('iframe', { class: 'frame', src: `${media}?${this.mtime}`, sandbox: 'allow-scripts', title: this.title });
      else if (this.has('md', 'markdown') && !this.editing) body = h('div', { class: 'scroll', ondblclick: () => this.toggle() }, h('div', { class: 'doc' }, markdown(this.text || '*Empty note*', this.folder)));
      else {
        body = h('textarea', { class: 'editor', spellcheck: 'false', 'aria-label': this.title, value: this.text, oninput: () => { this.text = body.value; this.setDirty(true); clearTimeout(this.timer); this.timer = setTimeout(() => this.save(), 1200); } });
        body.addEventListener('keydown', (e) => { if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); body.setRangeText('  ', body.selectionStart, body.selectionEnd, 'end'); body.dispatchEvent(new Event('input')); } });
        body.value = this.text;
      }
      if (!this.problem && this.has('md', 'markdown', 'html', 'htm')) button(this.editing ? 'Preview' : 'Edit', () => this.toggle());
    }
    button('Attach to chat', () => this.app.attach([this.path]));
    button('Open with default app', () => attempt(() => call('openExternal', this.path)));
    pane.replaceChildren(actions, body);
    if (body.classList.contains('editor')) body.focus();
  }

  link() {
    const get = (key) => new RegExp(`^${key}=(.*)$`, 'mi').exec(this.text)?.[1].trim() ?? '';
    const url = get('URL');
    return h('div', { class: 'scroll' }, h('div', { class: 'doc md' }, h('h1', {}, get('Title') || this.title.replace(/\.url$/, '')), h('p', {}, h('a', { href: url }, url)),
      get('Note') ? h('p', {}, get('Note')) : null, h('button', { onclick: () => call('openLink', url) }, 'Open in system browser')));
  }

  setDirty(on) { if (this.dirty !== on) { this.dirty = on; this.app.renderTabs(); } }
  async toggle() { await this.save(); this.editing = !this.editing; this.mount(this.pane); }

  async save(force = false) {
    clearTimeout(this.timer);
    if (!this.dirty || this.text === null) return true;
    const text = this.text;
    const r = await attempt(() => call('writeText', this.path, text, force ? 0 : this.mtime));
    if (!r) return false;
    if (r.conflict) {
      if (await ask(`"${this.title}" changed since you opened it. Replace it with your version? The other version stays recoverable for 30 days.`, { action: 'Replace' })) return this.save(true);
      this.setDirty(false);
      this.mount(this.pane);
      return true;
    }
    this.mtime = r.mtime;
    if (this.text === text) this.setDirty(false);
    return true;
  }

  close() { return this.save(); }

  async onLibrary() {
    if (this.dirty || this.text === null || !this.pane?.isConnected) return;
    const file = await call('readText', this.path).catch(() => null);
    if (file && file.mtime !== this.mtime && file.text !== this.text && !this.dirty) this.mount(this.pane);
    else if (file) this.mtime = file.mtime;
  }
}
