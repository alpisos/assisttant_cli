import { ask, attempt, call, h, toast } from './util.js';

/** The context items of one chat, for reading and editing by hand. */
export class ContextTab {
  constructor(chatId, title) {
    this.chatId = chatId;
    this.title = `Context: ${title}`;
  }

  mount(pane) {
    this.pane = pane;
    this.list = h('div', { class: 'items' });
    pane.replaceChildren(
      h('div', { class: 'toolbar' }, h('button', { onclick: () => this.add() }, 'Add item')),
      h('div', { class: 'scroll context' },
        h('p', { class: 'dim' }, 'Lasting facts and decisions from this chat. Assistttant keeps them up to date, and you can edit them. What every chat should know belongs in Memory.md.'),
        this.list),
    );
    this.load();
  }

  onLibrary() { if (!this.list.contains(document.activeElement)) this.load(); }

  async load() {
    const items = await attempt(() => call('context', this.chatId));
    if (!items || this.list.contains(document.activeElement)) return;
    this.list.replaceChildren(...(items.length ? items.map((i) => this.card(i)) : [h('p', { class: 'empty' }, 'No items yet. They appear as the chat settles things worth keeping.')]));
  }

  card(item) {
    const title = h('input', { value: item.title ?? '', 'aria-label': 'Title', placeholder: 'Title', spellcheck: 'false' });
    const text = h('textarea', { 'aria-label': 'Text', placeholder: 'What to keep', rows: '3' });
    text.value = item.text ?? '';
    const number = h('span', { class: 'number' }, item.n ? `#${item.n}` : 'new');
    const save = () => attempt(async () => {
      if (!title.value.trim() || (title.value === (item.title ?? '') && text.value === (item.text ?? ''))) return;
      const r = await call('saveContext', this.chatId, { id: item.id, title: title.value, text: text.value, updated: item.updated });
      if (r.conflict) {
        toast(`#${r.item.n} changed meanwhile to "${r.item.title}: ${r.item.text}". Edit it once more to replace that with yours.`, true);
        item.updated = r.item.updated;
        return;
      }
      Object.assign(item, r.item);
      number.textContent = `#${item.n}`;
    });
    const el = h('div', { class: 'card', onchange: save },
      h('div', { class: 'card-head' }, number, title, h('button', { 'aria-label': 'Delete item', onclick: async () => {
        if (item.id) {
          if (!(await ask(`Delete "${item.title}" from this chat's context?`, { action: 'Delete' }))) return;
          if ((await attempt(async () => { await call('removeContext', this.chatId, item.id); return true; })) !== true) return;
        }
        el.remove();
      } }, '×')), text);
    return el;
  }

  add() {
    this.list.querySelector('.empty')?.remove();
    const el = this.card({});
    this.list.append(el);
    el.querySelector('input').focus();
  }
}
