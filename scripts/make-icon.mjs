// Draws build/icon.png. Run with: npx electron scripts/make-icon.mjs
import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow } from 'electron';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <rect x="24" y="24" width="464" height="464" rx="88" fill="#0c0c0c" stroke="#3a3a3a" stroke-width="8"/>
  <path d="M136 164 L236 256 L136 348" fill="none" stroke="#16c60c" stroke-width="44" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M272 348 H384" stroke="#f2f2f2" stroke-width="44" stroke-linecap="round"/>
</svg>`;

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 512, height: 512, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  await win.loadURL(`data:text/html,${encodeURIComponent(`<body style="margin:0;overflow:hidden">${svg}`)}`);
  await new Promise((ok) => setTimeout(ok, 400));
  const image = await win.webContents.capturePage();
  const out = path.join(import.meta.dirname, '..', 'build', 'icon.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, image.resize({ width: 512, height: 512 }).toPNG());
  app.exit(0);
});
