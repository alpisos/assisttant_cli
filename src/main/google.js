import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';

const FOLDER = 'application/vnd.google-apps.folder';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const SCOPES = {
  app: 'https://www.googleapis.com/auth/drive.file',
  full: 'https://www.googleapis.com/auth/drive',
};
const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const page = (msg) => `<!doctype html><meta charset="utf-8"><title>Assistttant</title><body style="font:16px system-ui;background:#0c0c0c;color:#ccc;padding:48px">${msg}`;

export class GoogleError extends Error {
  constructor(message, { status = 0, fatal = false } = {}) {
    super(message);
    this.status = status;
    this.fatal = fatal; // stops a sync pass instead of being recorded against one file
  }
}

/** Google sign-in (OAuth for desktop apps, with PKCE) and the Drive REST API. */
export class Google {
  /** @param {{secrets: any, openExternal: (url: string) => any, fetch?: typeof fetch}} deps */
  constructor({ secrets, openExternal, fetch: f = globalThis.fetch }) {
    this.secrets = secrets;
    this.openExternal = openExternal;
    this.fetch = f;
    this.access = null;
    this.pending = null;
  }

  get configured() { return this.secrets.has('googleClientId') && this.secrets.has('googleClientSecret'); }
  get connected() { return this.configured && this.secrets.has('googleRefreshToken'); }

  async connect(accessLevel) {
    if (!this.configured) throw new GoogleError('Add your Google client ID and secret first.');
    this.pending?.cancel();
    const verifier = randomBytes(48).toString('base64url');
    const state = randomBytes(24).toString('base64url');
    const server = http.createServer();
    await new Promise((/** @type {(v?: any) => void} */ ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', () => ok()));
    const redirect = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
    try {
      const code = await new Promise((ok, fail) => {
        const timer = setTimeout(() => fail(new GoogleError('Google sign-in timed out.')), 5 * 60_000);
        this.pending = { cancel: () => fail(new GoogleError('Google sign-in was cancelled.')) };
        server.on('close', () => clearTimeout(timer));
        server.on('request', (req, res) => {
          const url = new URL(req.url, redirect);
          if (url.pathname !== '/' || url.searchParams.get('state') !== state) {
            res.writeHead(404).end();
            return;
          }
          const good = url.searchParams.get('code');
          res.writeHead(200, { 'content-type': 'text/html', connection: 'close' });
          res.end(page(good ? 'Google Drive is connected. You can close this tab.' : 'Sign-in was not completed. You can close this tab.'));
          if (good) ok(good);
          else fail(new GoogleError(`Google sign-in failed: ${url.searchParams.get('error') ?? 'no code returned'}`));
        });
        const params = new URLSearchParams({
          client_id: this.secrets.get('googleClientId'),
          redirect_uri: redirect,
          response_type: 'code',
          scope: SCOPES[accessLevel] ?? SCOPES.app,
          state,
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
          access_type: 'offline',
          prompt: 'consent',
        });
        this.openExternal(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
      });
      const tokens = await this.#token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect });
      if (!tokens.refresh_token) throw new GoogleError('Google did not return a long-lived sign-in. Try connecting again.');
      this.secrets.set('googleRefreshToken', tokens.refresh_token);
    } finally {
      this.pending = null;
      server.close();
      server.closeAllConnections();
    }
  }

  async disconnect() {
    const token = this.secrets.get('googleRefreshToken');
    this.secrets.set('googleRefreshToken', '');
    this.access = null;
    if (token) {
      await this.fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token }) }).catch(() => {});
    }
  }

  async #token(params) {
    const res = await this.fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: this.secrets.get('googleClientId'),
        client_secret: this.secrets.get('googleClientSecret'),
        ...params,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.error === 'invalid_grant') {
        this.secrets.set('googleRefreshToken', '');
        throw new GoogleError('Google sign-in has expired. Connect again in Settings.', { status: 401, fatal: true });
      }
      throw new GoogleError(`Google sign-in failed: ${data.error_description || data.error || res.status}`, { status: res.status, fatal: true });
    }
    this.access = { token: data.access_token, expires: Date.now() + (data.expires_in - 60) * 1000 };
    return data;
  }

  async request(url, options = {}, attempt = 0) {
    if (!this.connected) throw new GoogleError('Google Drive is not connected. Connect it in Settings.', { fatal: true });
    if (!this.access || this.access.expires < Date.now()) {
      this.refreshing ??= this.#token({ grant_type: 'refresh_token', refresh_token: this.secrets.get('googleRefreshToken') })
        .finally(() => { this.refreshing = null; });
      await this.refreshing;
    }
    let res;
    try {
      res = await this.fetch(url, { ...options, headers: { ...options.headers, authorization: `Bearer ${this.access.token}` } });
    } catch (err) {
      throw new GoogleError(`Could not reach Google Drive (${err.cause?.code ?? err.message})`, { fatal: true });
    }
    if (res.ok || res.status === 308) return res;
    const body = await res.json().catch(() => ({}));
    const reason = body.error?.errors?.[0]?.reason ?? '';
    if (res.status === 401 && attempt === 0) {
      this.access = null;
      return this.request(url, options, 1);
    }
    const limited = res.status === 429 || (res.status === 403 && /rateLimit/i.test(reason));
    if ((limited || res.status >= 500) && attempt < 4) {
      await new Promise((ok) => setTimeout(ok, 500 * 2 ** attempt + Math.random() * 300));
      return this.request(url, options, attempt + 1);
    }
    throw new GoogleError(`Google Drive: ${body.error?.message ?? `error ${res.status}`}`, {
      status: res.status,
      fatal: res.status === 401 || limited || reason === 'storageQuotaExceeded',
    });
  }

  async json(url, options) { return (await this.request(url, options)).json(); }

  async listAll(query, fields) {
    const files = [];
    let pageToken;
    do {
      const params = new URLSearchParams({ q: query, pageSize: '1000', fields: `nextPageToken,files(${fields})`, ...(pageToken && { pageToken }) });
      const data = await this.json(`${API}/files?${params}`);
      files.push(...data.files);
      pageToken = data.nextPageToken;
    } while (pageToken);
    return files;
  }

  async search(text, limit = 25) {
    const query = text ? `trashed=false and (name contains '${q(text)}' or fullText contains '${q(text)}')` : 'trashed=false';
    // Drive rejects orderBy together with fullText, so only the unfiltered list is ordered.
    const params = new URLSearchParams({ q: query, pageSize: String(limit), fields: 'files(id,name,mimeType,modifiedTime,webViewLink,size,parents)', ...(!text && { orderBy: 'modifiedTime desc' }) });
    return (await this.json(`${API}/files?${params}`)).files;
  }

  async meta(id, fields = 'id,name,mimeType,md5Checksum,size,webViewLink') {
    return this.json(`${API}/files/${encodeURIComponent(id)}?${new URLSearchParams({ fields })}`);
  }

  /** Download a file; Google Docs, Sheets and Slides are exported to a plain format. */
  async download(id) {
    const meta = await this.meta(id);
    const exportAs = {
      'application/vnd.google-apps.document': ['text/markdown', '.md'],
      'application/vnd.google-apps.spreadsheet': ['text/csv', '.csv'],
      'application/vnd.google-apps.presentation': ['text/plain', '.txt'],
      'application/vnd.google-apps.drawing': ['image/png', '.png'],
    }[meta.mimeType];
    const base = `${API}/files/${encodeURIComponent(id)}`;
    const res = await this.request(exportAs ? `${base}/export?${new URLSearchParams({ mimeType: exportAs[0] })}` : `${base}?alt=media`);
    return {
      meta,
      data: Buffer.from(await res.arrayBuffer()),
      name: exportAs ? meta.name + exportAs[1] : meta.name,
      mimeType: exportAs?.[0] ?? meta.mimeType,
    };
  }

  async createFolder(name, parent, appProperties) {
    return this.json(`${API}/files?fields=id,name,webViewLink`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER, ...(parent && { parents: [parent] }), ...(appProperties && { appProperties }) }),
    });
  }

  /** Create (no id) or replace the content of (id) a file. `convertTo` makes a native Google file. */
  async upload({ id = '', metadata = {}, data, mimeType = 'application/octet-stream', convertTo = '' }) {
    const meta = { ...metadata, ...(convertTo && { mimeType: convertTo }) };
    const start = await this.request(`${UPLOAD}/files${id ? `/${encodeURIComponent(id)}` : ''}?uploadType=resumable&fields=id,name,webViewLink,md5Checksum`, {
      method: id ? 'PATCH' : 'POST',
      headers: {
        'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-type': mimeType,
        'x-upload-content-length': String(data.length),
      },
      body: JSON.stringify(meta),
    });
    const res = await this.request(start.headers.get('location'), { method: 'PUT', headers: { 'content-type': mimeType }, body: data });
    return res.json();
  }

  async trash(id) {
    await this.request(`${API}/files/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
  }
}

/** Keeps the library in a "Assistttant" folder on Google Drive. Deleted files go to Drive's trash. */
export class DriveBackend {
  constructor(google) { this.google = google; this.id = 'drive'; }

  async list() {
    const items = await this.google.listAll(
      "trashed=false and appProperties has { key='assistttantSync' and value='1' }",
      'id,name,mimeType,md5Checksum,size,parents,createdTime,modifiedTime,appProperties',
    );
    const folders = items.filter((f) => f.mimeType === FOLDER).sort((a, b) => a.createdTime.localeCompare(b.createdTime) || a.id.localeCompare(b.id));
    const byId = new Map(folders.map((f) => [f.id, f]));
    const isRoot = (f) => f.appProperties?.assistttantRoot === '1';
    // Two devices can both create the root on first sync: treat every root as the same folder.
    const pathOf = (f, depth = 0) => {
      if (isRoot(f)) return '';
      const parent = byId.get(f.parents?.[0]);
      if (!parent || depth > 50) return null;
      const up = pathOf(parent, depth + 1);
      return up === null ? null : up ? `${up}/${f.name}` : f.name;
    };
    this.folders = new Map();
    for (const f of folders) {
      const p = pathOf(f);
      if (p !== null && !this.folders.has(p)) this.folders.set(p, Promise.resolve(f.id));
    }
    const files = new Map();
    const newestFirst = items
      .filter((f) => f.mimeType !== FOLDER && f.md5Checksum)
      .sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime) || a.id.localeCompare(b.id));
    for (const f of newestFirst) {
      let p = pathOf(f);
      if (p === null) continue;
      const entry = { hash: f.md5Checksum, size: Number(f.size), id: f.id };
      if (files.has(p)) {
        if (files.get(p).hash === entry.hash) continue; // harmless double upload
        const dot = p.lastIndexOf('.') > p.lastIndexOf('/') + 1 ? p.lastIndexOf('.') : p.length;
        p = `${p.slice(0, dot)} (copy ${f.id.slice(-6)})${p.slice(dot)}`;
      }
      files.set(p, entry);
    }
    return { files };
  }

  /** Folder id for a path, creating missing levels. Promises are cached so parallel uploads share one folder. */
  #folder(rel) {
    if (!this.folders.has(rel)) {
      const make = async () => {
        if (!rel) return (await this.google.createFolder('Assistttant', null, { assistttantSync: '1', assistttantRoot: '1' })).id;
        const cut = rel.lastIndexOf('/');
        const parent = await this.#folder(cut < 0 ? '' : rel.slice(0, cut));
        return (await this.google.createFolder(rel.slice(cut + 1), parent, { assistttantSync: '1' })).id;
      };
      const pending = make();
      pending.catch(() => this.folders.delete(rel));
      this.folders.set(rel, pending);
    }
    return this.folders.get(rel);
  }

  async #unchanged(entry) {
    const now = await this.google.meta(entry.id, 'md5Checksum,trashed');
    return now.md5Checksum === entry.hash && !now.trashed;
  }

  async read(_rel, entry) { return (await this.google.download(entry.id)).data; }

  async write(rel, data, entry) {
    if (entry) {
      if (!(await this.#unchanged(entry))) return false;
      await this.google.upload({ id: entry.id, data });
      return true;
    }
    const cut = rel.lastIndexOf('/');
    const parent = await this.#folder(cut < 0 ? '' : rel.slice(0, cut));
    await this.google.upload({ metadata: { name: rel.slice(cut + 1), parents: [parent], appProperties: { assistttantSync: '1' } }, data });
    return true;
  }

  async remove(_rel, entry) {
    if (!(await this.#unchanged(entry))) return false;
    await this.google.trash(entry.id);
    return true;
  }
}
