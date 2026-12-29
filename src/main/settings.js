import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NAME } from './rename.js';

export const DEFAULTS = {
  libraryPath: path.join(os.homedir(), NAME),
  deviceName: os.hostname(),
  model: 'claude-opus-5-6',
  claudePath: '', // empty: find Claude Code automatically
  effort: 'medium',
  permissions: 'ask', // 'ask' | 'trust'
  autoRefresh: true, // give Claude a fresh start when a chat gets long
  autoBranch: 'off', // 'off' | 'ask' | 'auto': start a branch when a message changes the subject
  syncMode: 'off', // 'off' | 'drive' | 'folder'
  syncFolder: '',
  driveAccess: 'app', // 'app' (files Assistttant creates) | 'full'
  theme: 'campbell',
  fontSize: 14,
  speak: false,
  keepInTray: false, // GNOME on Fedora shows no tray icons without an extension
  startAtLogin: false,
  seenTour: false,
  hotkey: 'Control+Alt+Space',
};

function writeAtomic(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // Keep a damaged file for inspection instead of silently overwriting it.
      try { fs.copyFileSync(file, `${file}.damaged`); } catch { /* unreadable: nothing to keep */ }
    }
    return {};
  }
}

/** Plain preferences. They stay on this device and are never synced. */
export class Settings {
  #file;
  #data;
  constructor(dir) {
    this.#file = path.join(dir, 'settings.json');
    this.#data = { ...DEFAULTS, ...readJson(this.#file) };
  }
  all() { return { ...this.#data }; }
  get(key) { return this.#data[key]; }
  update(patch) {
    for (const [key, value] of Object.entries(patch)) {
      if (!(key in DEFAULTS)) throw new Error(`Unknown setting: ${key}`);
      if (typeof value !== typeof DEFAULTS[key]) throw new Error(`Wrong type for setting: ${key}`);
      this.#data[key] = value;
    }
    writeAtomic(this.#file, JSON.stringify(this.#data, null, 2));
    return this.all();
  }
}

/**
 * API keys and Google tokens, encrypted by the operating system's keychain
 * (DPAPI on Windows, GNOME Keyring or KWallet on Fedora). Without a real
 * keychain, secrets are held in memory for the session and never written.
 */
export class Secrets {
  #file;
  #crypto;
  #plain = {};
  #stored = {}; // ciphertext, kept even when it cannot be read right now
  #writing = Promise.resolve();
  unreadable = {};
  constructor(dir, crypto) {
    this.#file = path.join(dir, 'secrets.json');
    this.#crypto = crypto;
    this.persistent = false;
  }
  async load() {
    this.persistent = await this.#crypto.available();
    this.#stored = readJson(this.#file);
    if (!this.persistent) return this;
    for (const [key, value] of Object.entries(this.#stored)) {
      try {
        this.#plain[key] = await this.#crypto.decrypt(Buffer.from(value, 'base64'));
      } catch { this.unreadable[key] = value; /* keychain locked, another account or the app's old name: leave the stored value alone */ }
    }
    return this;
  }
  get(key) { return this.#plain[key] ?? ''; }
  has(key) { return Boolean(this.#plain[key]); }
  /** Takes effect immediately; `flush` waits until it is on disk. */
  set(key, value) {
    if (value) this.#plain[key] = value;
    else delete this.#plain[key];
    if (!this.persistent) return;
    this.#writing = this.#writing.then(async () => {
      if (value) this.#stored[key] = (await this.#crypto.encrypt(value)).toString('base64');
      else delete this.#stored[key];
      writeAtomic(this.#file, JSON.stringify(this.#stored, null, 2), 0o600);
    }).catch((err) => { console.error('Could not save a key:', err.message); });
  }
  flush() { return this.#writing; }
}
