import { ask, attempt, call, h, menu } from './util.js';
import { C, chatMenu, openChat } from './chat.js';

const FOLDS = 'sessionFolds';
const byName = (a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' });

/** Every chat as a tree, like folders in a file manager, with the files that belong to each. */
export class SessionsTab {
  constructor(app) {
    this.app = app;
    this.title = 'Sessions';
    this.fixed = true;
    this.folds = new Map(JSON.parse(localStorage.getItem(FOLDS) ?? '[]')); // only what the user folded or unfolded
    this.chats = [];
  }

  mount(pane) {
    this.tree = h('div', { class: 'scroll tree', role: 'tree', 'aria-label': 'Sessions', onkeydown: (e) => this.key(e) });
    pane.replaceChildren(this.tree);
    this.refresh();
  }

  onChats() { clearTimeout(this.timer); this.timer = setTimeout(() => this.refresh(), 300); }
  onLibrary() { this.onChats(); }

  async refresh() {
    if (!this.tree?.isConnected) return;
    const turn = (this.turn = (this.turn ?? 0) + 1);
    const chats = await attempt(() => call('sessions'));
    if (!chats || turn !== this.turn) return;
    this.chats = chats.sort(byName);
    this.draw();
  }

  draw() {
    const focused = this.tree.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const live = this.chats.filter((c) => !c.deleted);
    const deleted = this.chats.filter((c) => c.deleted);
    const rows = this.level(live, 0);
    if (deleted.length) {
      const open = this.isOpen('deleted', false);
      rows.push(this.row({ key: 'deleted', depth: 0, label: `Deleted (${deleted.length})`, open }));
      if (open) rows.push(...this.level(deleted, 1));
    }
    this.tree.replaceChildren(...(rows.length ? rows : [h('p', { class: 'empty' }, 'No chats yet. Every new chat starts a session here.')]));
    const at = rows.find((r) => r.dataset.key === focused) ?? rows.find((r) => r.classList.contains('selected')) ?? rows[0];
    if (at) at.tabIndex = 0;
    if (focused) at?.focus();
  }

  /** The rows of these chats, each below the chat it belongs to. */
  level(chats, depth) {
    const byId = new Map(chats.map((c) => [c.id, c]));
    // Deleted chats stay together only if they were deleted together.
    const parentOf = (c) => { const p = byId.get(c.parent); return p && p.deleted === c.deleted ? p : null; };
    const rows = [];
    const seen = new Set();
    const add = (c, d) => {
      if (seen.has(c.id)) return;
      seen.add(c.id);
      const branches = chats.filter((x) => parentOf(x) === c);
      const inside = branches.length + c.files.length > 0;
      const open = inside && this.isOpen(c.id, !c.finished && !c.deleted);
      rows.push(this.row({
        key: c.id, depth: d, label: c.title, open: inside ? open : undefined,
        note: c.status || (c.conflict ? 'conflict copy' : c.finished ? 'finished' : ''),
        dim: c.finished || c.deleted, selected: c.id === C.id,
        action: c.deleted ? null : () => openChat(c.id),
        onmenu: (x, y) => (c.deleted ? this.deletedMenu(c, x, y) : chatMenu(c.id, x, y)),
      }));
      if (!open) { for (const b of branches) hide(b); return; }
      if (c.files.length) {
        const key = `${c.id}/files`;
        const shown = this.isOpen(key, false);
        rows.push(this.row({ key, depth: d + 1, label: `Files (${c.files.length})`, open: shown }));
        if (shown) for (const f of c.files) rows.push(this.row({ key: `${key}/${f}`, depth: d + 2, label: f.split('/').pop(), title: f, action: () => this.app.openFile(f) }));
      }
      for (const b of branches) add(b, d + 1);
    };
    const hide = (c) => { if (seen.has(c.id)) return; seen.add(c.id); for (const x of chats) if (parentOf(x) === c) hide(x); };
    for (const c of chats) if (!parentOf(c)) add(c, depth);
    for (const c of chats) add(c, depth); // two computers could make chats each other's parent; still show them
    return rows;
  }

  row({ key, depth, label, title = label, note = '', open, dim, selected, action, onmenu }) {
    const el = h('button', {
      class: `node${dim ? ' dim' : ''}${selected ? ' selected' : ''}`, role: 'treeitem', tabindex: '-1', title, 'data-key': key,
      'aria-level': String(depth + 1), 'aria-expanded': open === undefined ? null : String(open), style: `padding-left: calc(8px + ${depth * 2}ch)`,
      onclick: (e) => { if (open !== undefined && (!action || e.target.closest('.fold'))) this.fold(key, !open); else action?.(); },
      oncontextmenu: (e) => { e.preventDefault(); onmenu?.(e.clientX, e.clientY); },
    }, h('span', { class: 'fold', 'aria-hidden': 'true' }, open === undefined ? '' : open ? '▾' : '▸'), h('span', { class: 'name' }, label), note ? h('span', { class: 'dim' }, note) : null);
    return el;
  }

  isOpen(key, normal) { return this.folds.get(key) ?? normal; }

  fold(key, open) {
    this.folds.set(key, open);
    localStorage.setItem(FOLDS, JSON.stringify([...this.folds]));
    this.draw();
  }

  key(e) {
    const rows = [...this.tree.querySelectorAll('.node')];
    const at = rows.indexOf(document.activeElement);
    if (at < 0) return;
    const { key } = rows[at].dataset;
    const open = rows[at].getAttribute('aria-expanded');
    const level = (r) => Number(r.getAttribute('aria-level'));
    const go = (r) => { if (r) { rows[at].tabIndex = -1; r.tabIndex = 0; r.focus(); } };
    const chat = this.chats.find((c) => c.id === key && !c.deleted);
    if (e.key === 'ArrowDown') go(rows[at + 1]);
    else if (e.key === 'ArrowUp') go(rows[at - 1]);
    else if (e.key === 'ArrowRight') { if (open === 'false') this.fold(key, true); else if (open) go(rows[at + 1]); }
    else if (e.key === 'ArrowLeft') { if (open === 'true') this.fold(key, false); else go(rows.slice(0, at).findLast((r) => level(r) < level(rows[at]))); }
    else if (e.key === 'F2' && chat) chatMenu.rename(chat);
    else if (e.key === 'Delete' && chat) chatMenu.remove(chat.id);
    else return;
    e.preventDefault();
  }

  deletedMenu(c, x, y) {
    menu([
      ['Restore', () => attempt(() => call('restoreChat', c.id))],
      ['Delete for good', async () => { if (await ask(`Delete "${c.title}" for good? It cannot be restored after this.`, { action: 'Delete for good' })) await attempt(() => call('purgeChat', c.id)); }],
    ], x, y);
  }
}
