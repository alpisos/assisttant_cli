# Assistttant CLI

A personal desktop assistant for Windows and Fedora. It looks and works like Assistttant, but it runs on your Claude plan through Claude Code instead of an API key.

## How it differs from Assistttant

- **No API key.** Each task runs `claude -p` (Claude Code in print mode), signed in with your Claude account.
- **Usage counts toward your plan's limits**, together with claude.ai and Claude Code. The bottom bar shows how much of the 5-hour limit is used. Hover over it to see the weekly limit.
- **It's a separate app.** It has its own settings, its own data folder and its own default library (`~/Assisttant CLI`), so it can be installed next to Assistttant.
- **For your own use only.** Anthropic doesn't allow third-party products to offer claude.ai sign-in. If you share this app with other people, use Assistttant with an API key instead.

## Install

1. Install [Claude Code](https://code.claude.com/docs/en/setup), then run `claude` in a terminal once and sign in with your Claude account.
2. **Fedora:** in this folder, run

   ```bash
   sudo dnf install nodejs npm rpm-build libxcrypt-compat
   npm install
   npm run dist:linux
   sudo dnf install ./dist/assisttant-cli-*.rpm
   ```

   **Windows:** install Node.js, run `npm install` and `npm run dist:win`, then run `dist\Assisttant CLI Setup 0.4.0.exe`.

`npm start` runs the app without installing it.

Assistttant CLI finds `claude` on your PATH, in `~/.local/bin`, or in the other usual install folders. If yours is somewhere else, choose its location in Settings. **Test** in Settings shows which account Claude Code is signed in with.

## How it works

- **Each task runs as a Claude Code session.** The session id is kept with the chat, and the next message resumes that session. If Claude Code no longer has the session (for example, on another computer), a new one starts with a written summary of the chat so far.
- **The app's own tools** (files with undo, commands, the web tab, Google Drive, reminders, memory, questions and approvals) reach Claude Code through a small MCP server inside the app. It listens on `127.0.0.1`, and each task gets its own secret address.
- **Built-in tools are limited.** Claude Code's only built-in tools here are WebSearch, WebFetch and Read. Read may open only files that Claude Code itself saved for the current session, such as a PDF returned by `read_file`. Everything else is refused (`--permission-mode dontAsk`).
- **Settings and API keys are kept out.** Claude Code runs without your user or project settings files (`--setting-sources ""`) and with no MCP servers other than the app's (`--strict-mcp-config`). `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are removed from its environment, so usage always goes to your plan.
- **Messages sent mid-task.** A message typed while a task runs reaches Claude with the next tool result. If it arrives after the last tool call, it starts a new turn when the current one ends.
- **It can see a whole page of pictures.** `browser_images` scrolls the web tab to the bottom and shows Claude every picture on numbered sheets.
- **Context items.** Each chat keeps numbered notes with its lasting facts and decisions. The assistant writes them, and you can edit them: right-click the chat title and choose Open context. They are small files in `.assistttant/context`, so they sync, and each names the chats that use it.
- **Long chats use less of your plan.** With Auto-refresh (on by default), a chat that reaches about 120,000 tokens continues in a fresh Claude conversation. It gets Memory.md, the context items, a short handoff note and the latest messages. Nothing is deleted, and the assistant can search the older messages. "Refresh now" in the same menu does it by hand.
- **Sessions are trees of chats.** A branch is a chat started from another chat or from one of its messages. All chats of a session share one numbered list of context items, and each uses only some of them. Claude picks the items for a new branch, passes on what the parent needs, and writes a result for the parent when you finish a branch. The Sessions tab shows the tree and the files of each chat. Dragging a chat moves it with its branches, joins two sessions, or makes a branch its own session. Its context items come along: they get new numbers where those are taken, and items that chats staying behind also use are copied.
- **New topics can get their own branch.** With the New topics setting (off by default), Claude can call `start_branch` when a message changes the subject. The app then asks first or does it right away, and answers the message in the branch.
- **Deleted chats can be restored for 30 days.** They stay in their file, marked as deleted, and then every computer removes them. Versions before 0.5 still show them.
- **Search covers every chat.** Ctrl+H finds words in titles and messages, whatever the accents.
- **Chat files stay small.** Pictures in chats are separate files in `.assistttant/pictures`, named after their content, so each is stored and synced once. Chats from before 0.3 are converted when the app starts, and the old file stays in the `history` data folder for 30 days. Versions before 0.3 cannot show these pictures, so update every computer.
- **The rest is unchanged from Assistttant:** the library, sync, Drive, the web tab, approvals and undo.
- **The internal name keeps the old spelling** (`productName` in `package.json`, "Assisttant CLI"). The settings folder and the key that protects saved sign-ins depend on it, so changing it would sign you out.

## Limits

- Everything in Assistttant's README Limits section still applies.
- When your plan's usage limit is reached, tasks stop until it resets. Press Retry after that.
- Claude Code saves its sessions under `~/.claude/projects`. They also appear in `claude --resume` when you run it from the library folder.

## Development

```bash
npm start          # run from source
npm test           # task loop (against a fake Claude Code), tools, MCP server and sync
npm run test:e2e   # drives the real app against the fake Claude Code
npm run typecheck
```

| File | Purpose |
|---|---|
| `src/main/agent.js` | Runs Claude Code, turns its stream into chat events, approvals, sessions |
| `src/main/mcp.js` | The local MCP server that gives Claude Code the app's tools |
| `src/main/tools.js` | What the assistant can do, and what needs approval |
| `src/main/chats.js` | Saved chats, their pictures and search |
| `src/main/context.js` | Context items |
| `src/main/sync.js`, `google.js` | Sync engine, Google sign-in and Drive |
| `src/main/browser.js` | The web tab |
| `src/main/main.js` | Window, storage, the calls the interface may make |
| `src/renderer/` | The interface |
| `test/fake-claude.mjs` | A scripted stand-in for `claude -p`, used by the tests |
