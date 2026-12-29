// First file to run: moves data from before the app's name was corrected, then starts the app.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, dialog, safeStorage } from 'electron';
import { answerOldKeys, moveLibrary, moveSettings } from './rename.js';

if (process.env.ASSISTTTANT_OLD_KEYS) {
  answerOldKeys({ app, safeStorage });
} else {
  const data = app.getPath('userData');
  const own = process.env.ASSISTTTANT_USER_DATA; // tests bring their own folder
  if (!own && moveSettings(data) === 'open') {
    app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'assistttant-cli-')));
    app.whenReady().then(() => {
      dialog.showErrorBox('An older version is still open', 'Close Assistttant CLI, then start it again. Your chats and settings move to the new version by themselves.');
      app.exit();
    });
  } else {
    if (!own) moveLibrary(data);
    await import('./main.js');
  }
}
