# Assistttant CLI

A personal assistant for your desktop, for Fedora Linux and Windows. You give it tasks in plain words, and it writes files, researches online, runs commands and keeps your notes in order. It works through [Claude Code](https://code.claude.com/docs/en/overview), so it runs on your own Claude plan and needs no API key.

This is a hobby project. It is not made or endorsed by Anthropic.

## What it can do

- **Files:** a library folder for notes, pictures, links and documents, with undo for changes the assistant makes.
- **Web tab:** a browser you share with the assistant. You sign in to sites yourself.
- **Sessions:** chats form a tree. Start a branch for one part of the work, drag chats to group them, and finish a branch to send its result to the chat above it.
- **Context items:** short numbered notes with the facts and decisions of a session. Each chat uses only the ones it needs, so long projects use less of your plan.
- **Search:** Ctrl+H finds words in every chat.
- **Sync (optional):** your library, chats and reminders on several computers, through Google Drive or a shared folder.
- **Reminders and memory:** it can remind you of things and remember what you tell it to.

## Before you start

- You need your own Claude account with a plan that includes Claude Code. Everyone who uses the app signs in to Claude Code with their own account.
- The app has no Claude sign-in of its own and never handles your password or sign-in token. Claude Code does that.
- Tasks count toward your plan's usage limits, together with claude.ai and Claude Code.

Anthropic's rules for Claude Code are on its [legal page](https://code.claude.com/docs/en/legal-and-compliance).

## Install

There are no ready-made downloads yet, so you build the app yourself. The build can take ten minutes or more, some of it without any output.

**1. Claude Code.** [Install it](https://code.claude.com/docs/en/setup), run `claude` in a terminal once and sign in.

**2. The app, on Fedora:**

```bash
sudo dnf install git nodejs npm rpm-build libxcrypt-compat
git clone https://github.com/alpisos/assistttant_cli.git
cd assistttant_cli
npm install
npx electron-builder --linux rpm
sudo dnf install ./dist/assistttant-cli-*.rpm
```

**On Windows:** install [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org), then run this in a terminal and open the installer it puts in the `dist` folder:

```
git clone https://github.com/alpisos/assistttant_cli.git
cd assistttant_cli
npm install
npm run dist:win
```

New versions are developed and tested on Fedora. The Windows version of the latest releases has not been tested yet.

**3. First start.** A short tour shows you around. In Settings, press **Test** next to Claude Code to see which account it uses. If the app cannot find Claude Code, choose its location there.

**4. Google Drive (optional).** Google only lets registered apps into Drive, so you create your own free client. Settings lists the steps under Google Drive. Use the same client on all your computers.

**To update,** close the app, run `git pull` and `npm install` in the folder, then build and install again. Delete older installers from `dist` first.

## Privacy and safety

- Your chats, notes and settings stay on your computer, and in your own Google Drive or shared folder if you turn on sync. They are ordinary files without a password.
- Claude receives your messages and whatever the assistant reads for a task: files it opens, web pages, screenshots of the Web tab and command output. Your Claude account's privacy settings apply.
- The assistant asks before it runs a command, deletes something, reaches files outside the library, or clicks and types on a website. You can turn this off in Settings, but a malicious web page could take advantage of that.
- It refuses to type into password fields.

## Limits

- When your plan's usage limit is reached, tasks stop until it resets. Press Retry after that.
- Reminders appear only while the app is running.
- Empty folders, symbolic links, files over 200 MB, `.git` and `node_modules` do not sync.
- It can read replies aloud with the system voices. There is no voice input.
- Update every computer you sync with. Versions before 0.5 show deleted chats as normal ones, and versions before 0.3 cannot show the pictures in chats.
- Claude Code saves its conversations under `~/.claude/projects`, separately from the app's own chats.

## How it works

- **Each task runs `claude -p`**, the unmodified Claude Code installed on your computer. The conversation id is kept with the chat, and the next message resumes it. If Claude Code no longer has the conversation (for example, on another computer), a new one starts with a summary of the chat so far.
- **The app's own tools** (files with undo, commands, the web tab, Google Drive, reminders, memory, questions and approvals) reach Claude Code through a small MCP server inside the app. It listens on `127.0.0.1`, and each task gets its own secret address.
- **Built-in tools are limited** to WebSearch, WebFetch and Read. Read may open only files that Claude Code itself saved for the current conversation, such as a PDF returned by `read_file`. Everything else is refused (`--permission-mode dontAsk`).
- **Your Claude Code settings are left out.** It runs without your user or project settings files (`--setting-sources ""`) and with no MCP servers other than the app's (`--strict-mcp-config`). `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are currently removed from its environment.
- **Messages sent mid-task** reach Claude with the next tool result. If one arrives after the last tool call, it starts a new turn when the current one ends.
- **Context items** are small files in `.assistttant/context`. Each names its session and the chats that use it, so a change reaches all of them and two computers can add items without a conflict. Right-click a chat and choose Open context to edit them.
- **Branches.** Claude picks the items for a new branch, passes on what the chat above needs, and writes a result when you finish the branch. Moving a chat takes its branches and items along. Items get new numbers where theirs are taken, and items that chats staying behind also use are copied.
- **New topics can get their own branch.** With the New topics setting (off by default), Claude can call `start_branch` when a message changes the subject. The app asks first or does it right away, and answers the message in the branch.
- **Auto-refresh** (on by default): a chat that reaches about 120,000 tokens continues in a fresh Claude conversation with Memory.md, its context items, a short handoff note and the latest messages. Nothing is deleted, and the assistant can search the older messages.
- **Deleted chats can be restored for 30 days.** They stay in their file, marked as deleted, and are then removed on every computer.
- **Pictures in chats** are separate files in `.assistttant/pictures`, named after their content, so each is stored and synced once.
- **The name was corrected in 0.7.1.** Older versions wrote "Assisttant" in folder and package names. The new version replaces the old one and moves its settings, library and saved sign-ins at the first start (`src/main/rename.js`).

## Development

```bash
npm start          # run from source
npm test           # task loop (against a fake Claude Code), chats, context, tools and sync
npm run test:e2e   # drives the real app against the fake Claude Code
npm run typecheck
```

| File | Purpose |
|---|---|
| `src/main/agent.js` | Runs Claude Code, turns its stream into chat events, approvals, refreshing, finishing |
| `src/main/mcp.js` | The local MCP server that gives Claude Code the app's tools |
| `src/main/tools.js` | What the assistant can do, and what needs approval |
| `src/main/chats.js` | Saved chats and their tree, pictures and search |
| `src/main/context.js` | Context items |
| `src/main/sync.js`, `google.js` | Sync engine, Google sign-in and Drive |
| `src/main/browser.js` | The web tab |
| `src/main/start.js`, `rename.js` | First start after the name was corrected, then the app itself |
| `src/main/main.js` | Window, storage, the calls the interface may make |
| `src/renderer/` | The interface |
| `test/fake-claude.mjs` | A scripted stand-in for `claude -p`, used by the tests |

## License

There is no open-source license yet. You can read the code here, but please ask before you reuse it.
