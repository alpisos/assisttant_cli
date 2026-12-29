import { $, attempt, call, closePopup, h, openPopup, toast } from './util.js';
import { suggest } from './chat.js';

const EXAMPLES = [
  'Make a weekly meal plan with a shopping list and save it as a note',
  'Find three good articles about learning Linux and save the links with a short note on each',
  'Look at the files in my library and suggest a tidier folder structure. Do not move anything yet',
  'Remind me tomorrow at 9:00 to water the plants',
];

const CLAUDE_URL = 'https://code.claude.com/docs/en/setup';
const link = (href, text) => h('a', { href }, text);

/** [question, answer paragraphs]. An answer is a function so links are built fresh each time. */
const FAQ = [
  ['Getting started and cost', [
    ['What do I need?', () => ['Claude Code, signed in with your Claude account. ', link(CLAUDE_URL, 'Install Claude Code'), ', open a terminal, run "claude" and sign in once. Assistttant CLI uses that sign-in, so there is no API key.']],
    ['Does my Claude subscription cover this?', () => ['Yes. Tasks run on your Claude plan and count toward its usage limits, together with claude.ai and Claude Code. There is no separate bill.']],
    ['How much can I use it?', () => ["As much as your plan's limits allow. Long tasks and high effort use more. The bottom bar shows how much of the 5-hour limit is used; hover it for the weekly limit. To go further, choose Haiku or Sonnet, lower the effort, and start a new chat for each new subject."]],
    ['What happens when a chat gets very long?', () => ['Auto-refresh gives Claude a fresh start with the context items of the chat, a short note and the latest messages, so each message uses less of your plan. Nothing is deleted, and a line in the chat shows when it happened. You can turn it off in Settings, or do it yourself: right-click the chat title and choose Refresh now.']],
    ['It says my usage limit is reached.', () => ["Your plan's limit resets after a while; the bottom bar shows when. Press Retry in the chat after that."]],
    ['Does it work offline?', () => ['You can open and edit your files. Tasks, web pages and Drive need the internet.']],
  ]],
  ['Privacy and safety', [
    ['What is sent to Anthropic?', () => ['Your messages, and whatever Assistttant reads for a task: files it opens, web pages, screenshots of the Web tab, command output and Memory.md. Files it does not open stay on your computer. Opus 5.6 requires Anthropic to keep request data for 30 days.']],
    ['Can it delete or change my files?', () => ['It creates and edits files in your library without asking. It asks before deleting, running a command, or touching anything outside the library. Setting approvals to "Never ask" turns those questions off.']],
    ['How do I undo something?', () => ['Press Undo next to the step in the Work tab. This works for file changes, on the computer where they were made. Effects of commands, website actions and Drive changes cannot be undone from here.']],
    ['Can it see my passwords?', () => ['It refuses to type into password fields, so sign in to websites yourself in the Web tab. After that it can use the site as you, so it asks before it clicks or types.']],
    ['Where is my sign-in kept?', () => ['Your Claude sign-in belongs to Claude Code. The Google sign-in stays on this computer, encrypted by the system keychain. Neither syncs.']],
  ]],
  ['Everyday use', [
    ['Can I change my mind during a task?', () => ['Yes. Type in the chat and it sees your message at its next step. Press Stop, or Esc in the chat box, to end the task.']],
    ['It is waiting and nothing happens.', () => ['Look above the chat box. It is probably asking a question or waiting for your approval.']],
    ['Where are my files?', () => ['In the library folder shown in Settings. It is an ordinary folder, so you can open it in any other program too.']],
    ['What are context items?', () => ['Short numbered notes with the lasting facts and decisions of a session. Each chat uses only the ones it needs, and a change reaches every chat that uses the item. Assistttant writes them. To read or change them, right-click the chat title and choose Open context. What every chat should know belongs in Memory.md.']],
    ['What is a branch?', () => ['A new chat that starts from another one, for one part of the work. It gets only the context items it needs, so it uses less of your plan than one long chat. Right-click a chat and choose New branch, or right-click a message and choose Branch from here.']],
    ['Where do I see all my chats?', () => ['In the Sessions tab. A session is a chat with all its branches, shown like folders. Click a chat to open it, or right-click it for more. Files lists what you attached and what Assistttant made or changed there; files made by a command are not listed.']],
    ['Can it start branches by itself?', () => ['Yes, if you turn it on: Settings, New topics. When your message starts a clearly separate topic, it either asks you first or starts the branch right away. Undo stops the branch and has the message answered in the old chat.']],
    ['How do I group chats?', () => ['In the Sessions tab, drag a chat onto another one to put it there with all its branches, or onto the empty space below to make it its own session. Move to... in the right-click menu does the same. The context items a chat uses come along, and with your next message Assistttant adds what it needs from the new parent. Press Undo, or Ctrl+Z in the Sessions tab, to move it back.']],
    ['What does Finish do?', () => ['It closes a branch. Assistttant writes a short result, which the parent chat gets as a context item. The branch turns grey and folds away. Choose Reopen, or just write in it, to continue.']],
    ['Can I get a deleted chat back?', () => ['Yes, for 30 days. Open Deleted at the bottom of the Sessions tab, right-click the chat and choose Restore.']],
    ['How do I find something from an old chat?', () => ['Press Ctrl+H and type a few words. It looks through every message in all your chats and opens the one you pick.']],
    ['How does it remember things about me?', () => ['Tell it to remember something and it adds a line to Memory.md, which every new chat reads. Open that file to change or delete anything.']],
    ['Why did a reminder not appear?', () => ['Reminders only show while Assistttant is running. Turn on "Keep running in the tray" and "Start when I sign in" in Settings.']],
    ['Can I talk to it?', () => ['Not yet. It can read replies aloud, which you turn on in Settings.']],
  ]],
  ['Google Drive and sync', [
    ['How do I use it on two computers?', () => ['Install it on both, then choose the same sync method in Settings on each. Files, chats, memory and reminders sync. Install Claude Code and sign in on each computer.']],
    ['Why do I have to create a Google client?', () => ['Google only lets registered apps into Drive. Making your own free client keeps access between you and Google. Settings lists the steps. Use the same client on every computer.']],
    ['Google says the app is not verified.', () => ['That is expected for a client you made yourself. If you recognise your own app name, choose Advanced and continue.']],
    ['It cannot find a file that is in my Drive.', () => ['By default it only sees files it created. Change Access to "All of my Drive" in Settings, then disconnect and connect again.']],
    ['What if I edit the same file on both computers?', () => ['Both versions are kept. The second one gets "conflict" and the computer name in its file name.']],
  ]],
];

/** The Help tab: setup checklist, things to try, and questions. */
export function makeHelpTab(app, startTour) {
  return {
    title: 'Help',
    mount(pane) {
      const s = app.settings();
      const check = (done, text, button) => h('li', { class: done ? 'done' : '' }, h('span', {}, text), done ? null : button);
      const settingsButton = (text) => h('button', { onclick: app.openSettings }, text);
      const groups = FAQ.map(([title, items]) => {
        const rows = items.map(([question, answer]) => h('details', {}, h('summary', {}, question), h('p', {}, answer())));
        return { rows, el: h('section', {}, h('h3', {}, title), rows) };
      });
      const none = h('p', { hidden: true }, 'No question matches. Ask in the chat instead.');
      const filter = h('input', { placeholder: 'Search questions', 'aria-label': 'Search questions', oninput: () => {
        const words = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
        let any = false;
        for (const g of groups) {
          for (const row of g.rows) row.hidden = !words.every((w) => row.textContent.toLowerCase().includes(w));
          g.el.hidden = g.rows.every((row) => row.hidden);
          any ||= !g.el.hidden;
        }
        none.hidden = any;
      } });
      pane.replaceChildren(h('div', { class: 'scroll' }, h('div', { class: 'help' },
        h('h2', {}, 'Set up'),
        h('ul', { class: 'setup' },
          check(s.claudeFound, 'Install Claude Code and sign in (required)', settingsButton('Set up')),
          check(s.googleConnected, 'Connect Google Drive (optional)', settingsButton('Connect')),
          check(s.syncMode !== 'off', 'Turn on sync between computers (optional)', settingsButton('Set up'))),
        h('button', { class: 'outline', onclick: startTour }, 'Take the tour again'),
        h('h2', {}, 'Things to try'),
        h('p', {}, 'Choose one to put it in the chat box, then edit or send it.'),
        h('div', { class: 'examples' }, EXAMPLES.map((text) => h('button', { onclick: () => suggest(text) }, text))),
        h('h2', {}, 'Questions'),
        filter, groups.map((g) => g.el), none)));
    },
  };
}

/** Guided tour. `views` opens the matching tab; `done` runs once, whether finished or skipped. */
export function startTour({ app, views, done }) {
  let at = 0;
  const steps = [
    { title: 'Welcome to Assistttant', text: 'Give it a task in plain words and it does the work: writing files, researching online, organising what you save. This tour takes about a minute.' },
    { title: 'Chat', target: '#chat', text: 'Write your task here. Keep typing while it works to change or add something. Its questions and approval requests appear just above the chat box.' },
    { title: 'Work', target: '#pane', view: 'work', text: 'Every step shows up here as it happens. Click a step to see the details, or press Undo to reverse a file change.' },
    { title: 'Files', target: '#pane', view: 'files', text: 'Your library: notes, images, links and documents. Drop things in, or press Ctrl+Shift+V to save what you copied.' },
    { title: 'Web', target: '#pane', view: 'web', text: 'A browser you share with Assistttant. Sign in to a site here yourself if you want help with it. It asks before it clicks or types.' },
    { title: 'Status bar', target: '#status', text: 'Sync on the left. On the right, how much of your plan usage limit is used, whether it asks before risky steps, and which Claude model it uses. Click any of them except the usage to change it.' },
    { title: 'Connect Claude', key: true },
  ];
  const spot = h('div', { class: 'spot', hidden: true });
  const card = h('div', { class: 'popup dialog tour', role: 'dialog', 'aria-label': 'Tour' });

  const place = () => {
    const step = steps[at];
    const r = step.target ? $(step.target).getBoundingClientRect() : null;
    spot.hidden = !r;
    const c = card.getBoundingClientRect();
    let x = (innerWidth - c.width) / 2;
    let y = (innerHeight - c.height) / 2;
    if (r) {
      Object.assign(spot.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` });
      if (step.target === '#chat') x = r.x - c.width - 16;
      else if (step.target === '#status') { x = r.right - c.width - 16; y = r.y - c.height - 16; } else { x = r.x + (r.width - c.width) / 2; y = r.bottom - c.height - 32; }
    }
    card.style.left = `${Math.max(8, Math.min(x, innerWidth - c.width - 8))}px`;
    card.style.top = `${Math.max(8, Math.min(y, innerHeight - c.height - 8))}px`;
  };

  const keyStep = () => {
    const s = app.settings();
    const test = h('button', { class: 'outline', onclick: async () => {
      test.disabled = true;
      const message = await attempt(() => call('testClaude'));
      test.disabled = false;
      if (message) toast(message);
    } }, 'Test the connection');
    return [
      h('p', {}, 'Assistttant CLI works through Claude Code, signed in with your Claude plan. ', s.claudeFound ? 'Claude Code is installed.' : [link(CLAUDE_URL, 'Install Claude Code'), ' first.']),
      h('p', {}, 'If you have not signed in yet, open a terminal, run "claude" and follow the steps.'),
      test,
      h('p', { class: 'dim' }, 'You can also do this later in Settings.'),
    ];
  };

  const go = (to) => {
    if (to >= steps.length) { closePopup(); return; }
    at = to;
    draw();
  };
  const draw = () => {
    const step = steps[at];
    if (step.view) views[step.view]();
    const last = at === steps.length - 1;
    const next = h('button', { class: 'primary', type: 'button', onclick: () => go(at + 1) }, last ? 'Finish' : 'Next');
    card.replaceChildren(
      h('h2', {}, step.title), step.key ? h('div', {}, keyStep()) : h('p', {}, step.text),
      h('div', { class: 'choices' }, h('span', { class: 'dim' }, `${at + 1} of ${steps.length}`), h('span', { class: 'grow' }),
        last ? null : h('button', { type: 'button', onclick: closePopup }, 'Skip'),
        at ? h('button', { type: 'button', onclick: () => go(at - 1) }, 'Back') : null, next),
    );
    place();
    next.focus();
  };

  addEventListener('resize', place);
  openPopup(h('div', {}, spot, card), { sticky: true, onclose: () => { removeEventListener('resize', place); done(); } });
  draw();
}
