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
