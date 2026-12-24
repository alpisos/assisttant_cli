# Assistttant

A personal desktop assistant for Windows and Fedora, powered by Claude.

## Install

**Windows:** install Node.js, run `npm install` and `npm run dist:win` in this folder, then run `dist\Assistttant Setup 0.2.0.exe`. It is not code-signed, so SmartScreen may warn: choose More info, then Run anyway.

**Fedora:** clone this repository, then in its folder:

```bash
sudo dnf install nodejs npm rpm-build libxcrypt-compat
npm install
npm run dist:linux
sudo dnf install ./dist/assistttant-desktop-*.rpm
```

The Linux package has to be built on Linux. `npm start` runs the app without installing it.

## Set up

1. **Claude:** open Settings (Ctrl+,) and add an API key from the [Claude Console](https://platform.claude.com/settings/keys). Usage is billed there, so set a monthly limit. An `ant auth login` sign-in or `ANTHROPIC_API_KEY` also works. `ant` CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
2. **Google Drive (optional):** follow the steps in Settings to create your own Google client. Use the same client on every computer, because Google shows an app only the files that same client created.
3. **Sync:** choose Google Drive or a shared folder on each computer.

A short tour runs the first time you open the app. Press F1 for the setup checklist, example tasks and answers to common questions.

## How it works

- **Work** shows each step, with undo for file changes. **Files** is the library. **Web** is a browser that you and Assistttant share.
- The **chat panel** stays open. Type while a task runs and Assistttant sees it at its next step. Questions and approvals appear there too.
- The **library** is an ordinary folder (`~/Assistttant` by default). Chats and reminders are in its `.assistttant` folder. `Memory.md` holds what Assistttant remembers.
- **Sync** compares each file with the last version both sides had. If a file changed on two computers, both versions are kept. Deleted and replaced files stay recoverable for 30 days in the app's `history` data folder, and Drive deletions go to Drive's trash.
- Keys are encrypted with the system keychain and never sync.

By default Assistttant asks before it runs commands, deletes, leaves the library, contacts your local network, replaces Drive files, or clicks and types on websites. It never types into password fields.

## Limits

- Reminders appear only while Assistttant is running.
- Empty folders, symbolic links, files over 200 MB, `.git` and `node_modules` do not sync.
- Voice output uses the system voices. There is no voice input.
- Updates are manual: rebuild and reinstall.

## Development

```bash
npm start          # run from source
npm test           # agent, tools and sync, against a mock Claude and a mock Drive
npm run test:e2e   # drives the real app
npm run typecheck
npm run dist:win   # Windows installer
```

| File | Purpose |
|---|---|
| `src/main/agent.js` | Claude requests, the task loop, approvals, history repair |
| `src/main/tools.js` | What Assistttant can do, and what needs approval |
| `src/main/sync.js`, `google.js` | Sync engine, Google sign-in and Drive |
| `src/main/browser.js` | The web tab |
| `src/main/main.js` | Window, storage, the calls the interface may make |
| `src/renderer/` | The interface |
