// Small building blocks. Text always goes in as text nodes, never as HTML.
export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name === 'value') node.value = value;
    else node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

const PATHS = {
  play: 'M6 3.5v17l14-8.5z', pause: 'M5 4h5v16H5zM14 4h5v16h-5z',
  next: 'M4 4v16l11-8zM16 4h4v16h-4z', prev: 'M20 4v16L9 12zM4 4h4v16H4z',
};
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}

export function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}
export const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
export function ago(time) {
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${plural(minutes, 'minute')} ago`;
  if (minutes < 1440) return `${plural(Math.floor(minutes / 60), 'hour')} ago`;
  if (minutes < 43200) return `${plural(Math.floor(minutes / 1440), 'day')} ago`;
  return new Date(time).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}

// Turns web addresses inside plain text into links.
export function rich(text) {
  return text.split(/(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]])/).map((part, i) => (i % 2 ? h('a', { href: part, target: '_blank', rel: 'nofollow ugc noopener' }, part) : part));
}

export async function api(method, path, body) {
  const options = { method, headers: { 'X-Requested-With': 'bsm' } };
  if (body instanceof Blob) options.body = body;
  else if (body !== undefined) { options.body = JSON.stringify(body); options.headers['Content-Type'] = 'application/json'; }
  let response;
  try { response = await fetch(path, options); } catch { throw new Error("The server can't be reached. Check your connection."); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Try again.'), { status: response.status });
  return data;
}

let toastTimer;
export function toast(message) {
  const box = document.getElementById('toast');
  box.textContent = message;
  box.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('on'), 4000);
}

export function dialog(title, ...content) {
  const box = h('dialog', { 'aria-label': title, onclose: () => box.remove() },
    h('div', { class: 'dialog-head' }, h('h2', {}, title), h('button', { type: 'button', class: 'quiet', onclick: () => box.close() }, 'Close')),
    ...content);
  document.body.append(box);
  box.showModal();
  return box;
}

export function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));
}

// A form that shows its own errors and can't be sent twice.
export function form(fields, button, submit) {
  const problem = h('p', { class: 'problem', role: 'alert' });
  const send = h('button', { type: 'submit' }, button);
  return h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      problem.textContent = '';
      send.disabled = true;
      try { await submit(new FormData(e.target)); } catch (error) { problem.textContent = error.message; } finally { send.disabled = false; }
    },
  }, ...fields, problem, h('div', { class: 'actions' }, send));
}
