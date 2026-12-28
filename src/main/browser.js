import path from 'node:path';
import { WebContentsView, session } from 'electron';
import { clip } from './tools.js';
import { safeName } from './library.js';

const WORLD = 999; // isolated from the page's own scripts
const isWeb = (url) => /^https?:/i.test(url);

const SNAPSHOT = `(() => {
  const seen = (el) => {
    const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const label = (el) => (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.placeholder || el.innerText || el.alt || el.title || el.name || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
  const found = [...document.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[contenteditable=true]')].filter(seen).slice(0, 250);
  globalThis.__assistttant = found;
  const items = found.map((el, i) => {
    const tag = el.tagName.toLowerCase();
    const kind = tag === 'a' ? 'link' : tag === 'input' ? 'field:' + el.type : tag === 'textarea' ? 'field' : tag === 'select' ? 'select' : 'button';
    const extra = tag === 'a' ? ' -> ' + el.href.slice(0, 200) : (kind.startsWith('field') && el.type !== 'password' && el.value) ? ' = ' + el.value.slice(0, 100) : '';
    return '[' + i + '] ' + kind + ' "' + label(el) + '"' + extra;
  });
  return { title: document.title, url: location.href, text: (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n'), items };
})()`;

// The part of the page that scrolls: the page itself, or its largest scrolling box.
const SCROLLER = `
  const root = document.scrollingElement || document.documentElement;
  const scroller = root.scrollHeight > root.clientHeight + 40 ? root
    : [...document.querySelectorAll('body *')]
      .filter((el) => el.scrollHeight > el.clientHeight + 40 && el.clientHeight > innerHeight / 2 && /auto|scroll/.test(getComputedStyle(el).overflowY))
      .sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth)[0] || root;`;

// Pictures currently in the page, top to bottom. Icons and avatars are left out.
const PICTURES = `(() => { ${SCROLLER}
  const pictures = [...document.images].map((img) => {
    const r = img.getBoundingClientRect();
    return { img, r, src: img.currentSrc || img.src };
  }).filter(({ r, src }) => r.width >= 90 && r.height >= 90 && /^(https?:|data:image\\/)/i.test(src))
    .sort((a, b) => a.r.top - b.r.top || a.r.left - b.r.left)
    .map(({ img, src }) => ({ src, alt: (img.alt || '').replace(/\\s+/g, ' ').trim().slice(0, 80), link: img.closest('a[href]')?.href || '' }));
  return { pictures, atEnd: scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4 };
})()`;
const scrollPage = (to) => `(() => { ${SCROLLER} scroller.scrollTo({ top: ${to}, behavior: 'instant' }); return true; })()`;

const SHEET = { columns: 5, rows: 4, width: 300, height: 380 };
const PER_SHEET = SHEET.columns * SHEET.rows;
const MAX_PICTURE_BYTES = 15_000_000;

/** Runs in a blank page: draws numbered pictures on one sheet. Returns a JPEG data URL and the numbers that could not be drawn. */
const DRAW = `async (cells, s) => {
  const canvas = document.createElement('canvas');
  canvas.width = s.columns * s.width; canvas.height = Math.ceil(cells.length / s.columns) * s.height;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height);
  g.textBaseline = 'middle'; g.textAlign = 'center';
  const failed = [];
  for (const [i, cell] of cells.entries()) {
    const x = (i % s.columns) * s.width; const y = Math.floor(i / s.columns) * s.height;
    try {
      // Not img.decode(): it never finishes in a page that is not on screen.
      const img = new Image();
      await new Promise((ok, fail) => { img.onload = ok; img.onerror = fail; img.src = cell.data; });
      const k = Math.min((s.width - 8) / img.naturalWidth, (s.height - 8) / img.naturalHeight);
      const w = img.naturalWidth * k; const h = img.naturalHeight * k;
      g.drawImage(img, x + (s.width - w) / 2, y + (s.height - h) / 2, w, h);
    } catch { failed.push(cell.n); g.fillStyle = '#ddd'; g.fillRect(x + 4, y + 4, s.width - 8, s.height - 8); }
    g.fillStyle = '#000'; g.fillRect(x + 4, y + 4, 46, 32);
    g.fillStyle = '#fff'; g.font = 'bold 22px sans-serif'; g.fillText(String(cell.n), x + 27, y + 21);
  }
  return { sheet: canvas.toDataURL('image/jpeg', 0.85), failed };
}`;

/** The app's single web tab, driven by the user and, one chat at a time, by the agent. */
export class Browser {
  constructor({ window, library, emit, isRunning, libraryChanged }) {
    this.window = window;
    this.library = library;
    this.emit = emit;
    this.isRunning = isRunning;
    this.libraryChanged = libraryChanged;
    this.owner = null;
    this.view = null;
  }

  #ensure() {
    if (this.view && !this.view.webContents.isDestroyed()) return this.view;
    const ses = session.fromPartition('persist:web');
    if (!this.sessionReady) {
      this.sessionReady = true;
      ses.setPermissionRequestHandler((_wc, _permission, done) => done(false));
      ses.setPermissionCheckHandler(() => false);
      ses.on('will-download', (_event, item) => {
        const lib = this.library();
        const target = lib.freePath('Downloads', safeName(item.getFilename()));
        item.setSavePath(path.join(lib.root, target.rel));
        item.once('done', (_e, state) => {
          this.libraryChanged();
          this.emit({ type: 'toast', message: state === 'completed' ? `Saved ${target.rel}` : 'The download did not finish' });
        });
      });
    }
    const view = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const wc = view.webContents;
    // Pages see an ordinary Chrome, without the app's name.
    wc.setUserAgent(wc.getUserAgent().replace(/ (assistttant-desktop|Assistttant|Electron)\/\S+/gi, ''));
    wc.setWindowOpenHandler(({ url }) => { if (isWeb(url)) wc.loadURL(url).catch(() => {}); return { action: 'deny' }; });
    const guard = (event, url) => { if (!isWeb(url)) event.preventDefault(); };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    for (const name of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading']) {
      wc.on(/** @type {any} */ (name), () => this.#announce());
    }
    this.window.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 1100, height: 750 });
    view.setVisible(false);
    this.view = view;
    return view;
  }

  #announce() {
    const wc = this.view?.webContents;
    if (!wc || wc.isDestroyed()) return;
    this.emit({ type: 'web', url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(), back: wc.navigationHistory.canGoBack(), forward: wc.navigationHistory.canGoForward() });
  }

  layout(bounds) {
    if (!bounds) { this.view?.setVisible(false); return; }
    const view = this.#ensure();
    view.setBounds({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) });
    view.setVisible(true);
  }

  async go(url) {
    if (!isWeb(url)) throw new Error('Only http and https addresses are allowed');
    await this.#load(url);
  }

  async #load(url) {
    const wc = this.#ensure().webContents;
    let timer;
    const timeout = new Promise((ok) => { timer = setTimeout(ok, 25_000); }); // slow pages are still readable
    try {
      await Promise.race([wc.loadURL(url), timeout]);
    } catch (err) {
      if (err.code !== 'ERR_ABORTED') throw new Error(`The page did not load: ${err.code ?? err.message}`); // ERR_ABORTED: redirected
    } finally {
      clearTimeout(timer);
    }
  }

  command(name) {
    const wc = this.view?.webContents;
    if (!wc) return;
    if (name === 'back') wc.navigationHistory.goBack();
    if (name === 'forward') wc.navigationHistory.goForward();
    if (name === 'reload') wc.reload();
    if (name === 'stop') wc.stop();
  }

  current() {
    const wc = this.view?.webContents;
    return wc ? { url: wc.getURL(), title: wc.getTitle() } : { url: '', title: '' };
  }

  #claim(chatId, opening = false) {
    if (this.owner && this.owner !== chatId && this.isRunning(this.owner)) throw new Error('Another chat is using the web tab right now.');
    if (!opening && !isWeb(this.view?.webContents.getURL() ?? '')) throw new Error('No page is open. Use browser_open first.');
    this.owner = chatId;
    return this.#ensure().webContents;
  }

  #js(wc, code) { return wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]); }

  async #settle(wc) {
    await new Promise((ok) => setTimeout(ok, 600));
    for (let i = 0; i < 40 && wc.isLoading(); i++) await new Promise((ok) => setTimeout(ok, 200));
  }

  origin(chatId) { return new URL(this.#claim(chatId).getURL()).origin; }

  async open(chatId, url) {
    const wc = this.#claim(chatId, true);
    this.emit({ type: 'show-web' });
    await this.#load(url);
    await this.#settle(wc);
    return this.read(chatId);
  }

  async read(chatId) {
    const page = await this.#js(this.#claim(chatId), SNAPSHOT);
    return `${page.title}\n${page.url}\n\n${clip(page.text, 24_000)}\n\nElements:\n${page.items.join('\n')}`;
  }

  #ref(ref) {
    return `const el = globalThis.__assistttant?.[${Number(ref)}]; if (!el?.isConnected) throw new Error('gone');`;
  }

  async #act(wc, code) {
    try { return await this.#js(wc, `(() => { ${code} })()`); } catch {
      throw new Error('That element is no longer on the page. Use browser_read again.');
    }
  }

  async describe(chatId, ref) {
    return this.#act(this.#claim(chatId), `${this.#ref(ref)}
      return (el.tagName.toLowerCase() + ' "' + (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.placeholder || el.innerText || el.name || '').replace(/\\s+/g, ' ').trim().slice(0, 120) + '"');`);
  }

  async click(chatId, ref) {
    const wc = this.#claim(chatId);
    await this.#act(wc, `${this.#ref(ref)} el.scrollIntoView({ block: 'center' }); el.focus?.(); el.click(); return true;`);
    await this.#settle(wc);
    return this.read(chatId);
  }

  async type(chatId, ref, text, submit) {
    const wc = this.#claim(chatId);
    const outcome = await this.#act(wc, `${this.#ref(ref)}
      if (el.type === 'password') return 'password';
      el.scrollIntoView({ block: 'center' }); el.focus();
      const text = ${JSON.stringify(text)};
      if (el.isContentEditable) { el.textContent = text; }
      else if (el.tagName === 'SELECT') {
        const option = [...el.options].find((o) => o.text.trim() === text || o.value === text);
        if (!option) return 'option'; el.value = option.value;
      } else {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text })); el.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';`);
    if (outcome === 'password') throw new Error('Password fields are off limits. Ask the user to sign in themselves in the web tab.');
    if (outcome === 'option') throw new Error('The list has no such option.');
    if (submit) {
      for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type: /** @type {any} */ (type), keyCode: type === 'char' ? '\r' : 'Enter' });
    }
    await this.#settle(wc);
    return this.read(chatId);
  }

  /**
   * Scrolls the page from top to bottom and collects its pictures. They are gathered
   * at every step, because long pages remove what has scrolled out of view.
   */
  async pictures(chatId, { limit, signal }) {
    const wc = this.#claim(chatId);
    this.emit({ type: 'show-web' });
    const url = wc.getURL();
    const found = new Map();
    const started = Date.now();
    let more = false;
    let idle = 0;
    const step = async (code) => {
      signal?.throwIfAborted();
      if (this.#claim(chatId) !== wc || wc.getURL() !== url) throw new Error('The page changed while it was being scrolled. Try again.');
      return this.#js(wc, code);
    };
    await step(scrollPage('0'));
    await new Promise((ok) => setTimeout(ok, 700));
    for (;;) {
      const { pictures, atEnd } = await step(PICTURES);
      const before = found.size;
      for (const p of pictures) if (!found.has(p.src)) found.set(p.src, p);
      if (found.size > limit) { more = true; break; }
      // At the bottom, wait a little in case the page loads more.
      idle = atEnd && found.size === before ? idle + 1 : 0;
      if (idle >= 4) break;
      if (Date.now() - started > 90_000) { more = true; break; }
      await step(scrollPage('scroller.scrollTop + scroller.clientHeight * 0.7'));
      await new Promise((ok) => setTimeout(ok, 700));
    }
    await step(scrollPage('0'));
    const list = [...found.values()].slice(0, limit).map((p, i) => ({ n: i + 1, ...p }));
    const { sheets, failed } = await this.#sheets(list, wc.session, url, signal);
    return { url, list, sheets, failed, more };
  }

  async #sheets(list, ses, referrer, signal) {
    const cells = new Array(list.length);
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const i = next++;
        cells[i] = { n: list[i].n, data: await pictureData(list[i].src, ses, referrer, signal) };
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    signal?.throwIfAborted();
    const sheets = [];
    const failed = [];
    if (!cells.length) return { sheets, failed };
    // Drawn in a separate blank page without any session, so nothing from the site runs there.
    const view = new WebContentsView({ webPreferences: { partition: 'sheets', sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const wc = view.webContents;
    let timer;
    const timeout = new Promise((_ok, fail) => { timer = setTimeout(() => fail(new Error('The pictures took too long to draw.')), 60_000); });
    const draw = async () => {
      await wc.loadURL('about:blank');
      for (let i = 0; i < cells.length; i += PER_SHEET) {
        const out = await wc.executeJavaScript(`(${DRAW})(${JSON.stringify(cells.slice(i, i + PER_SHEET))}, ${JSON.stringify(SHEET)})`);
        sheets.push(Buffer.from(out.sheet.split(',')[1], 'base64'));
        failed.push(...out.failed);
      }
    };
    const drawing = draw();
    drawing.catch(() => {}); // reported below, unless the time limit came first
    try { await Promise.race([drawing, timeout]); } finally {
      clearTimeout(timer);
      if (!wc.isDestroyed()) wc.close();
    }
    return { sheets, failed };
  }

  async screenshot(chatId) {
    const wc = this.#claim(chatId);
    this.emit({ type: 'show-web' });
    await new Promise((ok) => setTimeout(ok, 400));
    // A capture can fail or come back empty while the window is being redrawn, so try a few times.
    for (let attempt = 0; attempt < 4; attempt++) {
      let timer;
      const timeout = new Promise((ok) => { timer = setTimeout(() => ok(null), 3000); });
      const image = await Promise.race([wc.capturePage().catch(() => null), timeout]);
      clearTimeout(timer);
      if (image && !image.isEmpty()) return image.toPNG();
      await new Promise((ok) => setTimeout(ok, 500));
    }
    throw new Error('The web tab is not visible, so it cannot be captured. Use browser_read.');
  }
}

/** A picture as a data URL, fetched the way the page itself loaded it. Returns '' when it cannot be read. */
async function pictureData(src, ses, referrer, signal) {
  if (src.startsWith('data:')) return src;
  try {
    const timeout = AbortSignal.timeout(15_000);
    const res = await ses.fetch(src, { referrer, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    if (!res.ok || !/^image\/[\w.+-]+$/.test(type) || Number(res.headers.get('content-length')) > MAX_PICTURE_BYTES) return '';
    const data = Buffer.from(await res.arrayBuffer());
    return data.length > MAX_PICTURE_BYTES ? '' : `data:${type};base64,${data.toString('base64')}`;
  } catch { return ''; }
}
