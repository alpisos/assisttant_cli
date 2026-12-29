/* global marked, DOMPurify */
export const call = window.assistttant.call;
export const $ = (selector) => document.querySelector(selector);

/** Build an element. Text children are always inserted as text, never as HTML. */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key in el && typeof value !== 'string') el[key] = value;
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export const libraryUrl = (p) => `library://files/${p.split('/').map(encodeURIComponent).join('/')}`;

/** Render Markdown safely. Relative images resolve against `folder` in the library. */
export function markdown(text, folder = '') {
  const el = h('div', { class: 'md' });
  el.innerHTML = DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: false }), {
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'video', 'audio'], FORBID_ATTR: ['style', 'id', 'class'],
  });
  for (const img of el.querySelectorAll('img')) {
    const src = img.getAttribute('src') ?? '';
    if (!/^[a-z]+:/i.test(src)) {
      const parts = (src.startsWith('/') ? src.slice(1) : `${folder ? `${folder}/` : ''}${src}`).split('/');
      const out = [];
      for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') { try { out.push(decodeURIComponent(p)); } catch { out.push(p); } } }
      img.src = libraryUrl(out.join('/'));
    } else if (!/^data:image\//i.test(src)) {
      // Remote images are blocked: loading one would tell its server you read this.
      img.replaceWith(h('a', { href: src }, `[image: ${img.alt || src}]`));
    }
  }
  return el;
}

/** `action` adds a button: [label, what it does]. */
export function toast(message, sticky = false, action = null, ms = action ? 12_000 : 6000) {
  const el = h('div', { class: 'toast', onclick: () => el.remove() }, message, action ? [' ', h('button', { onclick: action[1] }, action[0])] : null);
  $('#toasts').append(el);
  if (!sticky) setTimeout(() => el.remove(), ms);
  return el;
}

/** Run an async action and show any failure. */
export async function attempt(action) {
  try { return await action(); } catch (err) { toast(err.message); return undefined; }
}

export const bytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
export function ago(value) {
  const s = (Date.now() - new Date(value).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(value).toLocaleDateString();
}

// ---------------------------------------------------------------- popups

let onOverlayChange = () => {};
let closeCurrent = null;
export const setOverlayListener = (fn) => { onOverlayChange = fn; };
export const overlayOpen = () => !$('#overlay').hidden;

export function closePopup() {
  if (!overlayOpen()) return;
  const overlay = $('#overlay');
  overlay.hidden = true;
  overlay.replaceChildren();
  const done = closeCurrent;
  closeCurrent = null;
  done?.();
  onOverlayChange();
}

/** `sticky` popups ignore clicks outside them. */
export function openPopup(el, { modal = false, sticky = false, onclose } = {}) {
  closePopup();
  const overlay = $('#overlay');
  overlay.className = modal ? 'modal' : '';
  overlay.replaceChildren(el);
  overlay.hidden = false;
  closeCurrent = onclose;
  overlay.onmousedown = (e) => { if (e.target === overlay && !sticky) closePopup(); };
  onOverlayChange();
}

/** items: [label, action, hint] or null for a separator */
export function menu(items, x, y) {
  const el = h('div', { class: 'popup', role: 'menu' }, items.map((item) => (item
    ? h('button', { class: 'item', role: 'menuitem', onclick: () => { closePopup(); item[1](); } }, h('span', {}, item[0]), item[2] ? h('span', {}, item[2]) : null)
    : h('div', { class: 'sep' }))));
  openPopup(el);
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 8))}px`;
  el.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 8))}px`;
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const all = [...el.querySelectorAll('button')];
    all[(all.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length].focus();
    e.preventDefault();
  });
  el.querySelector('button')?.focus();
}

/** Searchable list. `find(query)` returns [label, action, hint, right-click menu?, depth?] rows. */
export function palette(placeholder, find) {
  let rows = [];
  let at = 0;
  let turn = 0;
  const list = h('div', { role: 'listbox' });
  const mark = () => {
    [...list.children].forEach((c, i) => { c.classList.toggle('on', i === at); c.setAttribute('aria-selected', String(i === at)); });
    list.children[at]?.scrollIntoView({ block: 'nearest' });
  };
  const run = (row) => { closePopup(); row[1](); };
  const refresh = async () => {
    const mine = ++turn;
    const next = await find(input.value.trim());
    if (mine !== turn) return;
    rows = next.slice(0, 60);
    at = 0;
    list.replaceChildren(...rows.map((row) => {
      const el = h('button', { class: 'item', role: 'option', tabindex: '-1', style: row[4] ? `padding-left: calc(10px + ${row[4] * 2}ch)` : null, onclick: () => run(row) }, h('span', {}, row[0]), row[2] ? h('span', {}, row[2]) : null);
      if (row[3]) el.addEventListener('contextmenu', (e) => { e.preventDefault(); menu(row[3], e.clientX, e.clientY); });
      return el;
    }));
    if (!rows.length) list.replaceChildren(h('div', { class: 'item dim' }, 'No matches'));
    mark();
  };
  const input = h('input', { placeholder, 'aria-label': placeholder, spellcheck: 'false', oninput: refresh, onkeydown: (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { at = (at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % (rows.length || 1); mark(); e.preventDefault(); }
    if (e.key === 'Enter' && rows[at]) { e.preventDefault(); run(rows[at]); }
  } });
  openPopup(h('div', { class: 'popup center' }, input, list));
  input.focus();
  refresh();
}

/** Ask to pick one of a few actions: [label, value]. Resolves to its value, or null. */
export function choose(message, options) {
  return new Promise((resolve) => {
    let result = null;
    const cancel = h('button', { type: 'button', onclick: closePopup }, 'Cancel');
    openPopup(h('div', { class: 'popup center dialog', role: 'dialog', 'aria-label': message }, h('p', {}, message),
      h('div', { class: 'choices' }, cancel, options.map(([label, value]) => h('button', { type: 'button', onclick: () => { result = value; closePopup(); } }, label)))),
    { modal: true, onclose: () => resolve(result) });
    cancel.focus();
  });
}

/** Ask for a line of text (`value` set) or a yes/no. Resolves to the text, true, or null. */
export function ask(message, { value, action = 'OK' } = {}) {
  return new Promise((resolve) => {
    let result = null;
    const input = value === undefined ? null : h('input', { value, 'aria-label': message, spellcheck: 'false' });
    const ok = h('button', { class: 'primary', type: 'submit' }, action);
    const form = h('form', { class: 'popup center dialog', onsubmit: (e) => { e.preventDefault(); result = input ? input.value.trim() || null : true; closePopup(); } },
      h('p', {}, message), input, h('div', { class: 'choices' }, h('button', { type: 'button', onclick: closePopup }, 'Cancel'), ok));
    openPopup(form, { modal: true, onclose: () => resolve(result) });
    if (input) {
      input.focus();
      const dot = value.lastIndexOf('.');
      input.setSelectionRange(0, dot > 0 ? dot : value.length);
    } else ok.focus();
  });
}
