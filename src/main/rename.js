// Versions before 0.7.1 misspelled the app's name in its folders ("Assisttant" with two t's).
// This moves what they left behind to the right name. Every step can be repeated safely.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NAME = 'Assistttant CLI';
export const OLD_NAME = 'Assisttant CLI';
export const OLD_ID = 'assisttant-cli';
export const moved = { settings: false }; // did it happen at this start?

const OURS = ['settings.json', 'secrets.json', 'sync-state.json', 'history', 'Partitions'];
const uses = (dir) => OURS.some((name) => fs.existsSync(path.join(dir, name)));
const isDir = (dir) => { try { return fs.lstatSync(dir).isDirectory(); } catch { return false; } };
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

function writeJson(file, data, space) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, space));
  fs.renameSync(`${file}.tmp`, file);
}

/** Is the older version still open? On Windows its open files stop the move instead. */
function isOpen(dir) {
  try {
    const [, host, pid] = /^(.*)-(\d+)$/.exec(fs.readlinkSync(path.join(dir, 'SingletonLock')));
    if (host !== os.hostname()) return false;
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM' && err.syscall === 'kill';
  }
}

/** Move the settings folder. Returns 'moved', 'open' (the older version is still running) or '' (nothing to do). */
export function moveSettings(data, old = path.join(path.dirname(data), OLD_NAME)) {
  if (!isDir(old) || !uses(old) || uses(data)) return '';
  if (isOpen(old)) return 'open';
  fs.rmSync(data, { recursive: true, force: true }); // at most Chromium's empty start files
  try {
    fs.renameSync(old, data);
  } catch (err) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) return 'open';
    throw err;
  }
  moved.settings = true;
  return 'moved';
}

/** Move the library when it is still in the old default folder. A library the user put elsewhere stays there. */
export function moveLibrary(data, { home = os.homedir(), claude = path.join(home, '.claude') } = {}) {
  const file = path.join(data, 'settings.json');
  const settings = readJson(file);
  const from = path.join(home, OLD_NAME);
  const to = path.join(home, NAME);
  if (!settings || (settings.libraryPath ?? from) !== from) return false;
  const there = isDir(path.join(to, '.assistttant')) && !fs.existsSync(from); // moved before, but interrupted
  if (!there) {
    if (!isDir(from)) return false;
    try {
      if (fs.existsSync(to)) fs.rmdirSync(to); // only when it is empty
      fs.renameSync(from, to);
    } catch (err) {
      console.error('The library keeps its old folder name:', err.message);
      if (!settings.libraryPath) writeJson(file, { ...settings, libraryPath: from }, 2);
      return false;
    }
  }
  // Sync compares with what it last saw in this folder, so it must know that this is the same one.
  const stateFile = path.join(data, 'sync-state.json');
  const state = readJson(stateFile);
  if (state?.root === from) writeJson(stateFile, { ...state, root: to });
  // Claude Code files its conversations under the folder they ran in.
  const project = (dir) => path.join(claude, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  try {
    if (isDir(project(from)) && !fs.existsSync(project(to))) fs.renameSync(project(from), project(to));
  } catch (err) { console.error('Claude Code starts new conversations:', err.message); }
  writeJson(file, { ...settings, libraryPath: to }, 2); // last: until here, a next start tries again
  return true;
}

const MARK = 'old-keys:';

/**
 * On Linux the keychain keeps the app's key under the app's name, so saved sign-ins
 * can only be opened by a process with the old name. Start one and let it read them.
 */
export function readOldKeys(stored, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ASSISTTTANT_OLD_KEYS: '1' }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill(), 30_000);
    child.stdout.on('data', (d) => { out += d; });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(stored));
    const done = () => {
      clearTimeout(timer);
      const line = out.split('\n').find((l) => l.startsWith(MARK));
      try { resolve(JSON.parse(line.slice(MARK.length))); } catch { resolve({}); }
    };
    child.on('error', done);
    child.on('close', done);
  });
}

/** The other side of readOldKeys: runs under the old name, without a window. */
export function answerOldKeys({ app, safeStorage }) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistttant-cli-keys-'));
  app.setName(OLD_NAME);
  app.setPath('userData', temp);
  app.whenReady().then(async () => {
    const plain = {};
    try {
      await safeStorage.isAsyncEncryptionAvailable();
      for (const [key, value] of Object.entries(JSON.parse(fs.readFileSync(0, 'utf8')))) {
        try { plain[key] = (await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'))).result; } catch { /* not one of ours */ }
      }
    } catch { /* answer with what there is */ }
    process.stdout.write(`${MARK}${JSON.stringify(plain)}\n`, () => {
      fs.rmSync(temp, { recursive: true, force: true });
      app.exit(0);
    });
  });
}
