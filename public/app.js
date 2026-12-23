import { ago, api, clock, dialog, field, form, h, icon, plural, rich, toast } from './ui.js';
import { player, secretOf } from './player.js';
import { ringCover, waveform } from './wave.js';

const main = document.getElementById('main');
let session = await api('GET', '/api/session').catch((error) => ({ me: null, siteName: 'Music', licenses: [], error }));
const LICENSE_NAMES = {
  'all-rights-reserved': 'All rights reserved', 'cc-by': 'Creative Commons BY', 'cc-by-sa': 'Creative Commons BY-SA', 'cc-by-nc': 'Creative Commons BY-NC',
  'cc-by-nc-sa': 'Creative Commons BY-NC-SA', 'cc-by-nd': 'Creative Commons BY-ND', 'cc-by-nc-nd': 'Creative Commons BY-NC-ND', cc0: 'Public domain (CC0)',
};

// ---- Getting around ----
let visit = 0;
export function go(path, replace = false) {
  if (!replace) { history.replaceState({ y: scrollY }, ''); history.pushState({ y: 0 }, '', path); } else history.replaceState({ y: 0 }, '', path);
  return render();
}
document.addEventListener('click', (e) => {
  const link = e.target.closest?.('a');
  if (!link || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || link.target || link.hasAttribute('download')) return;
  if (link.origin !== location.origin || /^\/(media|api|static)\/|\/feed\.xml$/.test(link.pathname) || link.getAttribute('href').startsWith('#')) return;
  e.preventDefault();
  link.closest('dialog')?.close();
  link.closest('details')?.removeAttribute('open');
  go(link.pathname + link.search);
});
addEventListener('popstate', (e) => render(e.state?.y || 0));
history.scrollRestoration = 'manual';

const PAGES = {
  '': home, feed, new: () => browse('New', '/api/tracks', 'No one has published a track yet.'),
  top: () => browse('Most played this week', '/api/tracks?sort=top', 'Nothing has been played this week yet.'),
  tag: (tag) => browse(`Tagged ${tag}`, `/api/tracks?tag=${encodeURIComponent(tag)}`, 'No tracks have this tag.'),
  search, upload, library, settings, activity, admin, login: () => account(false), join: () => account(true),
};
async function render(y = 0) {
  const mine = ++visit;
  const parts = location.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  drawHeader();
  main.setAttribute('aria-busy', 'true');
  let content;
  try {
    if (session.error) throw session.error;
    if (Object.hasOwn(PAGES, parts[0] || '')) content = await PAGES[parts[0] || ''](parts[1] || '');
    else if (parts[1] === 'sets' && parts[2]) content = await playlistPage(parts[0], parts[2]);
    else if (parts[1]) content = await trackPage(parts[0], parts[1]);
    else content = await profile(parts[0]);
  } catch (error) {
    if (error.status === 401) { if (mine === visit) go(`/login?then=${encodeURIComponent(location.pathname + location.search)}`, true); return; }
    content = { title: 'Not available', body: h('div', { class: 'narrow' }, h('h1', {}, 'Not available'), h('p', {}, error.message), h('p', {}, h('a', { href: '/new' }, 'See what is new'))) };
  }
  if (mine !== visit || !content) return;
  document.title = content.title ? `${content.title} | ${session.siteName}` : session.siteName;
  main.replaceChildren(content.body);
  main.removeAttribute('aria-busy');
  scrollTo(0, y);
  if (document.activeElement === document.body || !document.activeElement?.isConnected) main.focus({ preventScroll: true });
}
const signedIn = () => { if (!session.me) throw Object.assign(new Error('Sign in first.'), { status: 401 }); return session.me; };
// Runs an action that needs an account, sending visitors to sign in instead.
const act = (run) => async (e) => {
  if (!session.me) { go(`/login?then=${encodeURIComponent(location.pathname + location.search)}`); return; }
  try { await run(e); } catch (error) { toast(error.message); }
};
const withSecret = (track, path) => `/api/tracks/${track.id}${path}${secretOf(track)}`;

// ---- Header ----
function drawHeader() {
  const { me } = session;
  const link = (href, label) => h('a', { href, 'aria-current': location.pathname === href ? 'page' : null }, label);
  const query = location.pathname === '/search' ? new URLSearchParams(location.search).get('q') || '' : '';
  document.getElementById('top').replaceChildren(
    h('a', { class: 'brand', href: '/' }, h('img', { src: '/static/icon.svg', alt: '', width: 28, height: 28 }), h('span', {}, session.siteName)),
    h('nav', { 'aria-label': 'Main' }, me && link('/feed', 'Following'), link('/new', 'New'), link('/top', 'Most played')),
    h('form', { role: 'search', onsubmit: (e) => { e.preventDefault(); go(`/search?q=${encodeURIComponent(new FormData(e.target).get('q'))}`); } },
      h('input', { type: 'search', name: 'q', placeholder: 'Search', 'aria-label': 'Search tracks, people and playlists', value: query })),
    h('div', { class: 'who' },
      link('/upload', 'Upload'),
      me ? h('details', { class: 'menu' },
        h('summary', { 'aria-label': `Your account${me.unseen ? `, ${me.unseen} new` : ''}` }, avatar(me), me.unseen > 0 && h('span', { class: 'badge' }, me.unseen > 99 ? '99+' : me.unseen)),
        h('div', {}, link(`/${me.handle}`, 'Profile'), link('/library', 'Your tracks and playlists'), link('/activity', me.unseen ? `Activity (${me.unseen} new)` : 'Activity'), link('/settings', 'Settings'), me.admin && link('/admin', 'Reports'),
          h('button', { type: 'button', onclick: async () => { await api('POST', '/api/logout'); session.me = null; go('/'); } }, 'Sign out')))
        : link('/login', 'Sign in')));
}
document.addEventListener('click', (e) => { for (const menu of document.querySelectorAll('details.menu[open]')) if (!menu.contains(e.target)) menu.open = false; });

// ---- Pieces shared by several pages ----
function avatar(user) {
  if (user.avatar) return h('img', { class: 'avatar', src: user.avatar, alt: '', loading: 'lazy' });
  const tone = [...user.handle].reduce((n, c) => n + c.charCodeAt(0), 0) % 3;
  return h('span', { class: `avatar tone-${tone}`, 'aria-hidden': 'true' }, [...user.name][0].toUpperCase());
}
const cover = (track) => (track.art ? h('img', { src: track.art, alt: '', loading: 'lazy' }) : ringCover(track));
const person = (user) => h('a', { class: 'person', href: `/${user.handle}` }, avatar(user), h('span', {}, h('b', {}, user.name), h('span', {}, `@${user.handle}`)));

function pressButton(track, queue) {
  const button = h('button', { type: 'button', class: 'press', onclick: () => player.press(track, queue) });
  const update = () => {
    if (button.isConnected) button.wasConnected = true;
    else if (button.wasConnected) { player.removeEventListener('change', update); return; }
    const on = player.is(track) && player.playing;
    if (button.dataset.on === String(on)) return;
    button.dataset.on = on;
    button.replaceChildren(icon(on ? 'pause' : 'play'));
    button.setAttribute('aria-label', `${on ? 'Pause' : 'Play'} ${track.title}`);
  };
  player.addEventListener('change', update);
  update();
  return button;
}

function toggleButton(track, verb, names, state, total) {
  const button = h('button', { type: 'button', class: 'quiet' });
  const draw = () => {
    button.textContent = `${track[state] ? names[1] : names[0]}${track[total] ? ` ${track[total].toLocaleString()}` : ''}`;
    button.setAttribute('aria-pressed', String(track[state]));
  };
  button.addEventListener('click', act(async () => {
    const { on, count } = await api(track[state] ? 'DELETE' : 'PUT', withSecret(track, `/${verb}`));
    track[state] = on; track[total] = count;
    draw();
  }));
  draw();
  return button;
}

function actions(track) {
  return h('div', { class: 'track-actions' },
    toggleButton(track, 'like', ['Like', 'Liked'], 'liked', 'likes'),
    track.visibility === 'public' && toggleButton(track, 'repost', ['Repost', 'Reposted'], 'reposted', 'reposts'),
    h('button', { type: 'button', class: 'quiet', onclick: act(() => addToPlaylist(track)) }, 'Add to playlist'),
    h('button', { type: 'button', class: 'quiet', onclick: () => share(track) }, 'Share'));
}

function trackRow(track, queue, extra) {
  return h('article', { class: 'row' },
    h('a', { class: 'cover', href: track.url, tabindex: '-1', 'aria-hidden': 'true' }, cover(track)),
    h('div', { class: 'row-body' },
      track.repostedBy && h('p', { class: 'note' }, 'Reposted by ', h('a', { href: `/${track.repostedBy.handle}` }, track.repostedBy.name)),
      h('div', { class: 'row-head' },
        track.stream && pressButton(track, queue),
        h('div', { class: 'names' }, h('a', { class: 'title', href: track.url }, track.title), h('a', { href: `/${track.user.handle}` }, track.user.name)),
        h('div', { class: 'facts' }, h('span', { class: 'time' }, clock(track.duration)), h('span', {}, plural(track.plays, 'play')))),
      waveform(track, { queue }),
      h('div', { class: 'row-foot' }, actions(track), track.visibility === 'private' && h('span', { class: 'note' }, 'Private'), extra)));
}

async function trackList(path, empty) {
  const queue = [];
  const list = h('div', { class: 'rows' });
  const more = h('button', { type: 'button', class: 'more', onclick: () => load().catch((error) => toast(error.message)) }, 'Show more');
  let next = 0;
  async function load() {
    more.disabled = true;
    try {
      const page = await api('GET', `${path}${path.includes('?') ? '&' : '?'}offset=${next}`);
      for (const track of page.tracks) {
        if (queue.some((t) => t.id === track.id)) continue;
        queue.push(track);
        list.append(trackRow(track, queue));
      }
      next = page.next;
      more.hidden = next === null;
    } finally { more.disabled = false; }
  }
  await load();
  return queue.length ? h('div', {}, list, more) : h('p', { class: 'empty' }, empty);
}

async function browse(title, path, empty) {
  return { title, body: h('div', {}, h('h1', {}, title), await trackList(path, empty)) };
}

// ---- Dialogs ----
async function copy(text, done) {
  try { await navigator.clipboard.writeText(text); toast(done); } catch { toast('Copying is blocked here. Select the text and copy it yourself.'); }
}
function share(track) {
  const link = track.original?.url || location.origin + track.url;
  const embed = `<iframe src="${location.origin}/embed/${track.id}${secretOf(track)}" width="100%" height="152" style="border:0" allow="autoplay" title="${`${track.title} by ${track.user.name}`.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}"></iframe>`;
  const linkBox = h('input', { readonly: true, value: link, onfocus: (e) => e.target.select() });
  const codeBox = h('textarea', { readonly: true, rows: 4, value: embed, onfocus: (e) => e.target.select() });
  const now = Math.floor(player.positionOf(track));
  dialog(`Share ${track.title}`,
    track.visibility === 'private' && h('p', {}, 'This track is private. Anyone with this link can listen.'),
    field('Link', linkBox),
    track.original && h('p', {}, `This is the track's own page on ${track.original.server}.`),
    now > 0 && !track.original && h('label', { class: 'check' }, h('input', { type: 'checkbox', onchange: (e) => { linkBox.value = link + (e.target.checked ? `${link.includes('?') ? '&' : '?'}t=${now}` : ''); } }), h('span', {}, `Start at ${clock(now * 1000)}`)),
    h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => copy(linkBox.value, 'Link copied.') }, 'Copy link')),
    !track.original && [field('Player for your own site', codeBox),
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => copy(embed, 'Code copied.') }, 'Copy code'))]);
}
async function addToPlaylist(track) {
  const { playlists } = await api('GET', `/api/me/playlists?track=${track.id}`);
  const list = h('div', { class: 'checks' });
  const add = (p) => list.append(h('label', { class: 'check' }, h('input', {
    type: 'checkbox', checked: p.has,
    onchange: async (e) => {
      try { await api(e.target.checked ? 'PUT' : 'DELETE', `/api/playlists/${p.id}/tracks/${track.id}${secretOf(track)}`); toast(e.target.checked ? `Added to ${p.title}.` : `Removed from ${p.title}.`); } catch (error) { e.target.checked = !e.target.checked; toast(error.message); }
    },
  }), h('span', {}, p.title)));
  playlists.forEach(add);
  dialog('Add to playlist', list, form([field('New playlist', h('input', { name: 'title', required: true, maxlength: 120 }))], 'Create and add', async (data) => {
    const { playlist } = await api('POST', '/api/playlists', { title: data.get('title') });
    await api('PUT', `/api/playlists/${playlist.id}/tracks/${track.id}${secretOf(track)}`);
    add({ ...playlist, has: true });
    toast(`Added to ${playlist.title}.`);
  }));
}
function report(track) {
  const box = dialog(`Report ${track.title}`, form([
    field('What is wrong?', h('select', { name: 'kind' }, h('option', { value: 'copyright' }, 'It uses my work without permission'), h('option', { value: 'abuse' }, 'It is abusive or harmful'), h('option', { value: 'spam' }, 'It is spam'), h('option', { value: 'other' }, 'Something else'))),
    field('Details', h('textarea', { name: 'body', rows: 5, required: true, minlength: 10, maxlength: 5000 }), 'For a copyright report, name the original work and say how you hold the rights to it.'),
    field('How to reach you', h('input', { name: 'contact', maxlength: 200 }), 'Needed for copyright reports. Only the people running this server see it.'),
  ], 'Send report', async (data) => {
    await api('POST', withSecret(track, '/report'), Object.fromEntries(data));
    box.close();
    toast('Report sent.');
  }));
}
function confirmDelete(title, warning, button, run) {
  const box = dialog(title, h('p', {}, warning), form([], button, async () => { await run(); box.close(); }));
}

function trackForm(track, button, done) {
  const picture = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp' });
  const visibility = (value, label, hint) => h('label', { class: 'check' }, h('input', { type: 'radio', name: 'visibility', value, checked: track.visibility === value }), h('span', {}, h('b', {}, label), h('small', {}, hint)));
  return form([
    field('Title', h('input', { name: 'title', required: true, maxlength: 120, value: track.title })),
    h('div', { class: 'pair' },
      field('Genre', h('input', { name: 'genre', maxlength: 40, value: track.genre })),
      field('Tags', h('input', { name: 'tags', value: track.tags.join(', ') }), 'Separate them with commas.')),
    field('Description', h('textarea', { name: 'description', rows: 4, maxlength: 5000, value: track.description })),
    h('div', { class: 'pair' },
      field('Artwork', picture, 'Leave empty to use a ring drawn from the waveform.'),
      field('License', h('select', { name: 'license' }, session.licenses.map((l) => h('option', { value: l, selected: l === track.license }, LICENSE_NAMES[l]))))),
    h('fieldset', {}, h('legend', {}, 'Who can hear it'), visibility('public', 'Everyone', `It appears on your profile, in search and for your followers${session.server ? ', here and on other servers' : ''}.`), visibility('private', 'People with the link', 'It stays out of search and off your profile.')),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'downloadable', checked: track.downloadable }), h('span', {}, 'Let listeners download the original file')),
  ], button, async (data) => {
    if (picture.files[0]) await api('PUT', `/api/tracks/${track.id}/art`, picture.files[0]);
    const saved = await api('PATCH', `/api/tracks/${track.id}`, {
      title: data.get('title'), genre: data.get('genre'), description: data.get('description'), license: data.get('license'),
      tags: data.get('tags').split(',').map((t) => t.trim()).filter(Boolean), visibility: data.get('visibility'), downloadable: data.has('downloadable'),
    });
    await done(saved.track);
  });
}
function editTrack(track, after) {
  const box = dialog(`Edit ${track.title}`, trackForm(track, 'Save changes', async (saved) => { box.close(); toast('Changes saved.'); await after(saved); }),
    track.visibility === 'private' && h('div', { class: 'actions' }, h('button', { type: 'button', class: 'quiet', onclick: act(async () => { const { track: t } = await api('PATCH', `/api/tracks/${track.id}`, { resetSecret: true }); box.close(); toast('The old private link no longer works.'); await after(t); }) }, 'Replace the private link')),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'danger', onclick: () => confirmDelete(`Delete ${track.title}?`, 'The audio, its comments and its play count go too. This cannot be undone.', 'Delete track', async () => { await api('DELETE', `/api/tracks/${track.id}`); box.close(); toast('Track deleted.'); go('/library'); }) }, 'Delete track')));
}

// ---- Pages ----
async function home() {
  if (session.me) {
    const page = await api('GET', '/api/feed');
    return page.tracks.length ? feed() : browse('New', '/api/tracks', 'Nothing here yet. Upload the first track.');
  }
  const [top, fresh, { tags }] = await Promise.all([api('GET', '/api/tracks?sort=top'), api('GET', '/api/tracks'), api('GET', '/api/tags')]);
  const lead = top.tracks[0] || fresh.tracks[0];
  return { body: h('div', {},
    h('section', { class: 'hero' },
      h('h1', {}, 'Put your music up. Hear everyone else’s.'),
      lead && h('div', { class: 'hero-track' }, pressButton(lead, fresh.tracks), h('div', { class: 'names' }, h('a', { class: 'title', href: lead.url }, lead.title), h('a', { href: `/${lead.user.handle}` }, lead.user.name))),
      lead && waveform(lead, { big: true, queue: fresh.tracks }),
      h('p', { class: 'key' }, lead && [h('span', { class: 'low' }, 'Bass'), h('span', { class: 'mid' }, 'Middle'), h('span', { class: 'high' }, 'Treble')], h('a', { class: 'button', href: session.registration ? '/join' : '/login' }, session.registration ? 'Create an account' : 'Sign in'))),
    tags.length > 0 && h('p', { class: 'tags' }, tags.map((t) => h('a', { href: `/tag/${encodeURIComponent(t.tag)}` }, t.tag))),
    h('h2', {}, 'New'), await trackList('/api/tracks', 'No one has published a track yet. Yours could be the first.')) };
}
async function feed() {
  signedIn();
  return browse('Following', '/api/feed', 'Follow a few people and their tracks and reposts will appear here, newest first.');
}
// "@name@server" or a pasted link: ask that server, then open the result here.
async function lookUp(address) {
  try { await go((await api('POST', '/api/resolve', { text: address })).url, true); return null; } catch (error) {
    return { title: 'Search', body: h('div', { class: 'narrow' }, h('h1', {}, `Looking up ${address}`), h('p', {}, error.message), h('p', {}, 'An address looks like @name@server. You can also paste a link to an artist or a track.')) };
  }
}
async function search() {
  const q = new URLSearchParams(location.search).get('q') || '';
  if (session.server && /^(https?:\/\/\S+|@?[\w.-]+@[\w.-]+(:\d+)?)$/.test(q.trim())) {
    if (session.me) return lookUp(q.trim());
    return { title: 'Search', body: h('div', { class: 'narrow' }, h('h1', {}, 'Search'), h('p', {}, h('a', { href: `/login?then=${encodeURIComponent(location.pathname + location.search)}` }, 'Sign in'), ' to look up artists on other servers.')) };
  }
  if (!q.trim()) return { title: 'Search', body: h('div', {}, h('h1', {}, 'Search'), h('p', { class: 'empty' }, `Type a title, a person, a genre or a tag in the box above.${session.server ? ' For an artist on another server, type their address, such as @name@server.' : ''}`)) };
  const path = `/api/search?q=${encodeURIComponent(q)}`;
  const { people, playlists } = await api('GET', path);
  return { title: `Search: ${q}`, body: h('div', {}, h('h1', {}, `Results for ${q}`),
    people.length > 0 && h('section', {}, h('h2', {}, 'People'), h('div', { class: 'people' }, people.map(person))),
    playlists.length > 0 && h('section', {}, h('h2', {}, 'Playlists'), h('ul', { class: 'plain' }, playlists.map((p) => h('li', {}, h('a', { href: p.url }, p.title), ` by ${p.user.name}`)))),
    h('h2', {}, 'Tracks'), await trackList(path, 'No tracks match. Try fewer words.')) };
}

async function trackPage(handle, slug) {
  const { track } = await api('GET', `/api/users/${encodeURIComponent(handle)}/tracks/${encodeURIComponent(slug)}${location.search}`);
  const queue = [track];
  const top = h('section', { class: 'track-top' },
    h('div', { class: 'cover' }, cover(track)),
    h('div', { class: 'track-names' }, h('div', { class: 'row-head' }, track.stream && pressButton(track, queue), h('div', {}, h('h1', {}, track.title), h('p', {}, h('a', { href: `/${track.user.handle}` }, track.user.name)))),
      h('p', { class: 'facts' }, h('span', { class: 'time' }, clock(track.duration)), h('span', {}, plural(track.plays, 'play')), track.published && h('span', {}, `Published ${ago(track.published)}`), track.visibility === 'private' && h('span', {}, 'Private'))));
  const notices = [
    track.original && h('p', { class: 'note' }, `From ${track.original.server}. `, h('a', { href: track.original.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open the original page')),
    track.removed && h('p', { class: 'warn' }, `The people running this server took this track down: ${track.removed}`),
    track.status === 'processing' && h('p', { class: 'warn' }, 'This track is being converted. It will be playable in a moment.'),
    track.status === 'failed' && h('p', { class: 'warn' }, track.error || 'This track could not be converted.'),
  ];
  if (track.status === 'processing') { const here = visit; setTimeout(() => { if (visit === here) render(scrollY); }, 3000); }

  let { comments } = await api('GET', withSecret(track, '/comments'));
  const marks = h('div', { class: 'marks' });
  const bubble = h('p', { class: 'bubble', 'aria-hidden': 'true' });
  const list = h('ol', { class: 'comments' });
  const jump = (at) => player.playAt(track, at / 1000, queue);
  function drawComments() {
    marks.replaceChildren(...comments.map((c) => {
      const mark = h('button', { type: 'button', tabindex: '-1', title: `${clock(c.at)} ${c.user.name}: ${c.body}`, onclick: () => jump(c.at) }, avatar(c.user));
      mark.style.left = `${c.at / track.duration * 100}%`;
      return mark;
    }));
    list.replaceChildren(...comments.map((c) => h('li', {},
      avatar(c.user),
      h('div', {}, h('p', { class: 'comment-head' }, h('a', { href: `/${c.user.handle}` }, c.user.name), h('button', { type: 'button', class: 'at', 'aria-label': `Play from ${clock(c.at)}`, onclick: () => jump(c.at) }, clock(c.at)), h('span', {}, ago(c.created))), h('p', {}, c.body)),
      c.removable && h('button', { type: 'button', class: 'quiet', 'aria-label': `Remove comment by ${c.user.name}`, onclick: act(async () => { await api('DELETE', `/api/comments/${c.id}`); comments = comments.filter((x) => x !== c); drawComments(); }) }, 'Remove'))));
    heading.textContent = comments.length ? plural(comments.length, 'comment') : 'No comments yet';
  }
  const heading = h('h2', {});
  const input = h('input', { name: 'body', required: true, maxlength: 500, autocomplete: 'off', placeholder: 'Write a comment' });
  let pinned = null; // the moment someone started typing, so the comment lands where they heard it
  input.addEventListener('input', () => { pinned = input.value ? pinned ?? Math.round(player.positionOf(track) * 1000) : null; follow(); });
  const stamp = h('span', {}, 'Comment at 0:00');
  const writer = form([h('label', { class: 'field' }, stamp, input)], 'Post comment', async () => {
    const { comment } = await api('POST', withSecret(track, '/comments'), { body: input.value, at: pinned ?? Math.round(player.positionOf(track) * 1000) });
    comments = [...comments, comment].sort((a, b) => a.at - b.at || a.id - b.id);
    input.value = ''; pinned = null;
    drawComments(); follow();
  });
  function follow() {
    if (!marks.isConnected && marks.dataset.seen) { player.removeEventListener('time', follow); return; }
    if (marks.isConnected) marks.dataset.seen = '1';
    const now = player.positionOf(track) * 1000;
    stamp.textContent = `Comment at ${clock(pinned ?? now)}`;
    const current = player.is(track) ? comments.findLast((c) => c.at <= now && now - c.at < 4000) : null;
    if (bubble.dataset.id === String(current?.id)) return;
    bubble.dataset.id = String(current?.id);
    bubble.classList.toggle('on', !!current);
    if (current) {
      const share = current.at / track.duration;
      bubble.replaceChildren(h('b', {}, current.user.name), ` ${current.body}`);
      bubble.style.left = share < 0.5 ? `${share * 100}%` : 'auto';
      bubble.style.right = share < 0.5 ? 'auto' : `${(1 - share) * 100}%`;
    }
  }
  player.addEventListener('time', follow);
  drawComments(); follow();

  const start = Number(new URLSearchParams(location.search).get('t'));
  const reload = (t) => go(t.url, true);
  return { title: `${track.title} by ${track.user.name}`, body: h('div', { class: 'track' }, top, ...notices,
    track.stream && h('div', { class: 'stage' }, waveform(track, { big: true, queue }), marks, bubble),
    h('div', { class: 'row-foot' }, actions(track),
      start > 0 && track.stream && h('button', { type: 'button', onclick: () => jump(start * 1000) }, `Play from ${clock(start * 1000)}`),
      track.download && h('a', { class: 'quiet', href: track.download, download: true }, 'Download'),
      track.mine ? h('button', { type: 'button', class: 'quiet', onclick: () => editTrack(track, reload) }, 'Edit') : h('button', { type: 'button', class: 'quiet', onclick: () => report(track) }, 'Report')),
    h('div', { class: 'columns' },
      h('section', {}, heading, track.stream && (session.me ? writer : h('p', {}, h('a', { href: `/login?then=${encodeURIComponent(location.pathname + location.search)}` }, 'Sign in'), ' to comment on this track.')), list),
      h('aside', {}, track.description && h('p', { class: 'words' }, rich(track.description)),
        h('dl', {}, track.genre && [h('dt', {}, 'Genre'), h('dd', {}, track.genre)], h('dt', {}, 'License'), h('dd', {}, LICENSE_NAMES[track.license])),
        track.tags.length > 0 && h('p', { class: 'tags' }, track.tags.map((t) => h('a', { href: `/tag/${encodeURIComponent(t)}` }, t)))))) };
}

async function profile(handle) {
  const { user } = await api('GET', `/api/users/${encodeURIComponent(handle)}`);
  const tab = new URLSearchParams(location.search).get('tab') || 'tracks';
  const base = `/api/users/${user.handle}`;
  const who = user.mine ? 'You have' : `${user.name} has`;
  let content;
  if (tab === 'followers' || tab === 'following') {
    const { people } = await api('GET', `${base}/${tab}`);
    content = people.length ? h('div', { class: 'people' }, people.map(person)) : h('p', { class: 'empty' }, tab === 'followers' ? `${who} no followers yet.` : `${who} not followed anyone yet.`);
  } else if (tab === 'playlists') {
    content = playlistList((await api('GET', `${base}/playlists`)).playlists, `${who} no playlists yet.`);
  } else {
    const kind = ['reposts', 'likes'].includes(tab) ? tab : 'tracks';
    content = await trackList(`${base}/${kind}`, { tracks: `${who} not published a track yet.`, reposts: `${who} not reposted anything yet.`, likes: `${who} not liked anything yet.` }[kind]);
  }
  const link = (name, label) => h('a', { href: `/${user.handle}${name === 'tracks' ? '' : `?tab=${name}`}`, 'aria-current': tab === name ? 'page' : null }, label);
  const followLabel = () => (user.pending ? 'Requested' : user.following ? 'Following' : 'Follow');
  const follow = h('button', { type: 'button', 'aria-pressed': String(user.following), onclick: act(async () => {
    const now = await api(user.following ? 'DELETE' : 'PUT', `${base}/follow`);
    user.following = now.following; user.pending = !!now.pending;
    const draw = () => { follow.textContent = followLabel(); follow.setAttribute('aria-pressed', String(user.following)); };
    draw();
    // The other server usually answers within a second or two.
    if (user.pending) setTimeout(async () => { const found = await api('GET', base).catch(() => null); if (found && user.pending && follow.isConnected) { Object.assign(user, { following: found.user.following, pending: found.user.pending }); draw(); } }, 1500);
  }) }, followLabel());
  return { title: user.name, body: h('div', {},
    h('section', { class: 'profile' }, avatar(user), h('div', {}, h('h1', {}, user.name), h('p', { class: 'note' }, user.address || `@${user.handle}`, user.address && h('button', { type: 'button', class: 'quiet copy', onclick: () => copy(user.address, 'Address copied.') }, 'Copy address')), user.bio && h('p', { class: 'words' }, rich(user.bio)),
      h('div', { class: 'actions' }, user.mine ? h('a', { class: 'button', href: '/settings' }, 'Edit profile') : follow, user.original ? h('a', { class: 'quiet', href: user.original.url, target: '_blank', rel: 'noopener noreferrer' }, `Open on ${user.original.server}`) : h('a', { class: 'quiet', href: `/${user.handle}/feed.xml` }, 'Podcast feed')))),
    h('nav', { class: 'tabs', 'aria-label': 'Profile' }, link('tracks', plural(user.counts.tracks, 'track')), link('reposts', 'Reposts'), !user.original && [link('likes', 'Likes'), link('playlists', 'Playlists'), link('followers', plural(user.counts.followers, 'follower')), link('following', `${user.counts.following.toLocaleString()} following`)]),
    content) };
}

function playlistList(playlists, empty) {
  if (!playlists.length) return h('p', { class: 'empty' }, empty);
  return h('ul', { class: 'plain' }, playlists.map((p) => h('li', {}, h('a', { href: p.url }, p.title), ` ${plural(p.count, 'track')}${p.visibility === 'private' ? ', private' : ''}`)));
}
async function playlistPage(handle, slug) {
  const { playlist } = await api('GET', `/api/users/${encodeURIComponent(handle)}/playlists/${encodeURIComponent(slug)}${location.search}`);
  const queue = playlist.tracks;
  const again = () => render(scrollY);
  const move = (i, by) => act(async () => {
    const order = queue.map((t) => t.id);
    [order[i], order[i + by]] = [order[i + by], order[i]];
    await api('PATCH', `/api/playlists/${playlist.id}`, { order });
    await again();
  });
  const total = queue.reduce((n, t) => n + t.duration, 0);
  const edit = () => {
    const box = dialog(`Edit ${playlist.title}`, form([
      field('Title', h('input', { name: 'title', required: true, maxlength: 120, value: playlist.title })),
      field('Description', h('textarea', { name: 'description', rows: 4, maxlength: 5000, value: playlist.description })),
      field('Who can see it', h('select', { name: 'visibility' }, h('option', { value: 'public', selected: playlist.visibility === 'public' }, 'Everyone'), h('option', { value: 'private', selected: playlist.visibility === 'private' }, 'People with the link'))),
    ], 'Save changes', async (data) => { const { playlist: p } = await api('PATCH', `/api/playlists/${playlist.id}`, Object.fromEntries(data)); box.close(); toast('Changes saved.'); go(p.url, true); }),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'danger', onclick: () => confirmDelete(`Delete ${playlist.title}?`, 'The tracks in it stay where they are.', 'Delete playlist', async () => { await api('DELETE', `/api/playlists/${playlist.id}`); box.close(); toast('Playlist deleted.'); go('/library'); }) }, 'Delete playlist')));
  };
  return { title: playlist.title, body: h('div', {}, h('h1', {}, playlist.title),
    h('p', { class: 'facts' }, h('a', { href: `/${playlist.user.handle}` }, playlist.user.name), h('span', {}, plural(queue.length, 'track')), h('span', { class: 'time' }, clock(total)), playlist.visibility === 'private' && h('span', {}, 'Private')),
    playlist.description && h('p', { class: 'words' }, rich(playlist.description)),
    h('div', { class: 'actions' }, queue.some((t) => t.stream) && h('button', { type: 'button', onclick: () => player.playAt(queue.find((t) => t.stream), 0, queue) }, 'Play all'), playlist.mine && h('button', { type: 'button', class: 'quiet', onclick: edit }, 'Edit'),
      h('button', { type: 'button', class: 'quiet', onclick: () => copy(location.origin + playlist.url, 'Link copied.') }, 'Copy link')),
    queue.length ? h('div', { class: 'rows' }, queue.map((t, i) => trackRow(t, queue, playlist.mine && h('span', { class: 'track-actions' },
      i > 0 && h('button', { type: 'button', class: 'quiet', 'aria-label': `Move ${t.title} up`, onclick: move(i, -1) }, 'Move up'),
      i < queue.length - 1 && h('button', { type: 'button', class: 'quiet', 'aria-label': `Move ${t.title} down`, onclick: move(i, 1) }, 'Move down'),
      h('button', { type: 'button', class: 'quiet', 'aria-label': `Remove ${t.title} from this playlist`, onclick: act(async () => { await api('DELETE', `/api/playlists/${playlist.id}/tracks/${t.id}`); await again(); }) }, 'Remove')))))
      : h('p', { class: 'empty' }, playlist.mine ? 'Empty so far. Use "Add to playlist" on any track.' : 'This playlist is empty.')) };
}

function sendFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', '/api/tracks');
    request.setRequestHeader('X-Requested-With', 'bsm');
    request.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    request.upload.onprogress = (e) => onProgress(e.loaded / e.total);
    request.onload = () => {
      let data = {};
      try { data = JSON.parse(request.responseText); } catch { /* a proxy answered instead */ }
      if (request.status === 201) resolve(data.track);
      else reject(new Error(data.error || (request.status === 413 ? 'This file is too large for this server.' : 'The upload failed. Try again.')));
    };
    request.onerror = () => reject(new Error('The upload was cut off. Check your connection and try again.'));
    request.send(file);
  });
}
async function upload() {
  signedIn();
  const jobs = h('div', { class: 'jobs' });
  const picker = h('input', { type: 'file', multiple: true, accept: 'audio/*,.flac,.wav,.aif,.aiff,.m4a,.ogg,.opus,.ape,.wv', class: 'hidden-input', id: 'files', onchange: () => { add(picker.files); picker.value = ''; } });
  let chain = Promise.resolve();
  function add(files) {
    for (const file of [...files]) {
      const state = h('p', { role: 'status' }, 'Waiting');
      const bar = h('progress', { max: 1, value: 0, 'aria-label': `Uploading ${file.name}` });
      const job = h('section', { class: 'job' }, h('h2', {}, file.name), state, bar);
      jobs.append(job);
      chain = chain.then(async () => {
        try {
          const track = await sendFile(file, (share) => { bar.value = share; state.textContent = share < 1 ? `Uploading, ${Math.floor(share * 100)}%` : 'Saving'; });
          bar.remove();
          state.textContent = 'Uploaded. Converting for streaming.';
          track.visibility = 'public';
          const details = trackForm(track, 'Publish', async (saved) => {
            details.replaceWith(h('p', {}, h('a', { href: saved.url }, `Open ${saved.title}`)));
            job.querySelector('h2').textContent = saved.title;
            toast(saved.visibility === 'public' ? 'Published.' : 'Saved as private.');
          });
          job.append(h('p', { class: 'note' }, 'Private until you publish it.'), details);
          watch(track.id, state, job);
        } catch (error) { bar.remove(); state.textContent = error.message; state.className = 'problem'; }
      });
    }
  }
  async function watch(id, state, job) {
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      if (!job.isConnected) return;
      const found = await api('GET', `/api/tracks/${id}`).catch((e) => ({ gone: e.status === 404 }));
      if (found.gone) return;
      if (found.track?.status === 'ready') { state.textContent = `Ready to play, ${clock(found.track.duration)}`; return; }
      if (found.track?.status === 'failed') { state.textContent = found.track.error; state.className = 'problem'; return; }
    }
  }
  const drop = h('label', {
    class: 'drop', for: 'files',
    ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); }, ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); add(e.dataTransfer.files); },
  }, h('b', {}, 'Drop audio files here, or choose them'), h('span', {}, `WAV, FLAC, AIFF, MP3, OGG, M4A and more, up to ${Math.floor(session.maxUploadBytes / 1048576).toLocaleString()} MB each. Your original file is kept as it is.`));
  return { title: 'Upload', body: h('div', { class: 'narrow' }, h('h1', {}, 'Upload'), picker, drop, h('p', { class: 'note' }, 'Only upload music you made or have permission to share.'), jobs) };
}

async function library() {
  signedIn();
  const [first, { playlists }] = await Promise.all([api('GET', '/api/me/tracks'), api('GET', '/api/me/playlists')]);
  const body = h('tbody', {});
  const words = { processing: 'Converting', failed: 'Could not convert' };
  const more = h('button', { type: 'button', class: 'more', onclick: act(async () => fill(await api('GET', `/api/me/tracks?offset=${next}`))) }, 'Show more');
  let next;
  function fill(page) {
    for (const t of page.tracks) {
      body.append(h('tr', {}, h('td', {}, h('a', { href: t.url }, t.title)), h('td', {}, t.removed !== undefined ? 'Taken down' : words[t.status] || (t.visibility === 'public' ? 'Public' : 'Private')), h('td', {}, t.playsThisWeek.toLocaleString()), h('td', {}, t.plays.toLocaleString()), h('td', {}, t.likes.toLocaleString()), h('td', {}, t.comments.toLocaleString()),
        h('td', {}, h('button', { type: 'button', class: 'quiet', 'aria-label': `Edit ${t.title}`, onclick: () => editTrack(t, () => render(scrollY)) }, 'Edit'))));
    }
    next = page.next; more.hidden = next === null;
  }
  fill(first);
  return { title: 'Your tracks and playlists', body: h('div', {}, h('h1', {}, 'Your tracks and playlists'), h('h2', {}, 'Tracks'),
    first.tracks.length ? h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Title', 'Status', 'Plays this week', 'All plays', 'Likes', 'Comments', ''].map((t) => h('th', { scope: 'col' }, t)))), body), more) : h('p', { class: 'empty' }, h('a', { href: '/upload' }, 'Upload your first track')),
    h('h2', {}, 'Playlists'), playlistList(playlists, 'No playlists yet. Use "Add to playlist" on any track to start one.')) };
}

async function activity() {
  signedIn();
  const { activity: items } = await api('GET', '/api/activity');
  session.me.unseen = 0;
  drawHeader();
  const link = (a) => a.track && h('a', { href: a.track.url }, a.track.title);
  const text = { like: (a) => [' liked ', link(a)], repost: (a) => [' reposted ', link(a)], follow: () => ' followed you', comment: (a) => [' commented on ', link(a), ` at ${clock(a.at)}: ${a.body}`] };
  return { title: 'Activity', body: h('div', { class: 'narrow' }, h('h1', {}, 'Activity'), items.length ? h('ul', { class: 'activity' }, items.map((a) => h('li', { class: a.seen ? null : 'fresh' }, avatar(a.user), h('p', {}, h('a', { href: `/${a.user.handle}` }, a.user.name), text[a.kind](a), h('small', {}, ago(a.created)))))) : h('p', { class: 'empty' }, 'Likes, reposts, comments and new followers will show up here.')) };
}

async function settings() {
  const me = signedIn();
  const picture = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp' });
  const password = (name, label, auto, hint) => field(label, h('input', { type: 'password', name, required: true, autocomplete: auto }), hint);
  return { title: 'Settings', body: h('div', { class: 'narrow' }, h('h1', {}, 'Settings'),
    h('h2', {}, 'Profile'),
    form([field('Name', h('input', { name: 'name', required: true, maxlength: 60, value: me.name })), field('Bio', h('textarea', { name: 'bio', rows: 4, maxlength: 2000, value: me.bio })), field('Picture', picture)], 'Save changes', async (data) => {
      if (picture.files[0]) await api('PUT', '/api/me/avatar', picture.files[0]);
      session.me = (await api('PATCH', '/api/me', Object.fromEntries(data))).me;
      drawHeader();
      toast('Changes saved.');
    }),
    h('h2', {}, 'Playback'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: player.even, onchange: (e) => player.setEven(e.target.checked) }), h('span', {}, h('b', {}, 'Even out loudness'), h('small', {}, 'Turns loud masters down so tracks sit at a similar level. Saved in this browser.'))),
    h('h2', {}, 'Password'),
    form([password('current', 'Current password', 'current-password'), password('password', 'New password', 'new-password', 'At least 10 characters. There is no email reset, so keep it somewhere safe.')], 'Change password', async (data) => { await api('POST', '/api/me/password', Object.fromEntries(data)); toast('Password changed. Other devices are signed out.'); }),
    h('h2', {}, 'Take your things with you'),
    h('p', {}, 'Everything you have made here, in one file: tracks, playlists, likes, comments and who you follow, with links to your original audio.'),
    h('div', { class: 'actions' }, h('a', { class: 'button', href: '/api/me/export', download: true }, 'Download my data')),
    h('h2', {}, 'Delete account'),
    h('p', {}, `Deletes your profile, tracks, comments and playlists from this server${session.server ? ', and asks other servers to delete their copies' : ''}. Your handle can't be used again. This cannot be undone.`),
    form([password('password', 'Password', 'current-password')], 'Delete my account', async (data) => { await api('POST', '/api/me/delete', Object.fromEntries(data)); session.me = null; toast('Account deleted.'); go('/'); })) };
}

async function admin() {
  signedIn();
  const [{ reports }, { servers }] = await Promise.all([api('GET', '/api/admin/reports'), session.server ? api('GET', '/api/admin/servers') : { servers: null }]);
  const again = () => render(scrollY);
  const button = (label, method) => h('button', { type: 'button', class: 'quiet', onclick: act(async () => { await method(); await again(); }) }, label);
  return { title: 'Reports', body: h('div', { class: 'narrow' }, h('h1', {}, 'Reports'), reports.length ? reports.map((r) => h('section', { class: r.closed ? 'job closed' : 'job' },
    h('h2', {}, h('a', { href: r.track.url }, r.track.title)),
    h('p', { class: 'note' }, `${{ copyright: 'Copyright', abuse: 'Abuse', spam: 'Spam', other: 'Other' }[r.kind]} report ${r.reporter ? `from @${r.reporter} ` : ''}${ago(r.created)}${r.closed ? ', closed' : ''}`),
    h('p', { class: 'words' }, r.body), r.contact && h('p', {}, `Contact: ${r.contact}`),
    h('div', { class: 'track-actions' },
      r.track.removed === null ? h('button', { type: 'button', class: 'quiet', onclick: () => { const box = dialog(`Take down ${r.track.title}`, form([field('Reason', h('input', { name: 'reason', required: true, maxlength: 500 }), 'The artist sees this.')], 'Take down', async (data) => { await api('POST', `/api/admin/tracks/${r.track.id}/remove`, { reason: data.get('reason') }); box.close(); await again(); })); } }, 'Take track down') : button('Put track back', () => api('POST', `/api/admin/tracks/${r.track.id}/restore`)),
      button(r.track.ownerSuspended ? `Unsuspend @${r.track.owner}` : `Suspend @${r.track.owner}`, () => api('POST', `/api/admin/users/${r.track.owner}/${r.track.ownerSuspended ? 'unsuspend' : 'suspend'}`)),
      !r.closed && button('Close report', () => api('POST', `/api/admin/reports/${r.id}/close`))))) : h('p', { class: 'empty' }, 'No reports.'),
    servers && h('section', {}, h('h2', {}, 'Other servers'),
      servers.length > 0 && h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Server', 'People', 'Tracks', 'State', ''].map((t) => h('th', { scope: 'col' }, t)))), h('tbody', {}, servers.map((s) => h('tr', {},
        h('td', {}, s.domain), h('td', {}, s.people.toLocaleString()), h('td', {}, s.tracks.toLocaleString()), h('td', {}, s.blocked ? 'Blocked' : s.fails ? `Not answering, ${plural(s.waiting, 'message')} waiting` : 'Connected'),
        h('td', {}, s.blocked ? button('Unblock', () => api('DELETE', `/api/admin/servers/${s.domain}/block`)) : h('button', { type: 'button', class: 'quiet', onclick: () => confirmDelete(`Block ${s.domain}?`, 'Its people, tracks and comments are removed from here, and follows in both directions end. Unblocking does not bring them back.', 'Block server', async () => { await api('PUT', `/api/admin/servers/${s.domain}/block`); await again(); }) }, 'Block'))))))),
      form([field('Block a server', h('input', { name: 'domain', required: true, placeholder: 'spam.example', autocapitalize: 'none' }))], 'Block server', async (data) => { await api('PUT', `/api/admin/servers/${encodeURIComponent(data.get('domain'))}/block`); await again(); }))) };
}

async function account(joining) {
  const then = new URLSearchParams(location.search).get('then') || '/';
  const safe = /^\/(?![/\\])/.test(then) ? then : '/';
  if (session.me) { go(safe, true); return null; }
  if (joining && !session.registration) throw new Error('This server is not taking new accounts.');
  const other = `${joining ? '/login' : '/join'}?then=${encodeURIComponent(safe)}`;
  return { title: joining ? 'Create an account' : 'Sign in', body: h('div', { class: 'narrow' }, h('h1', {}, joining ? 'Create an account' : 'Sign in'),
    form([
      joining && field('Name', h('input', { name: 'name', required: true, maxlength: 60, autocomplete: 'name' }), 'Your artist name, or whatever you go by.'),
      field('Handle', h('input', { name: 'handle', required: true, maxlength: 30, autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' }), joining && `Your address will be ${location.host}/handle.`),
      field('Password', h('input', { type: 'password', name: 'password', required: true, minlength: joining ? 10 : null, autocomplete: joining ? 'new-password' : 'current-password' }), joining && 'At least 10 characters. No email is needed, so there is no email reset either.'),
    ], joining ? 'Create account' : 'Sign in', async (data) => { session.me = (await api('POST', joining ? '/api/join' : '/api/login', Object.fromEntries(data))).me; go(safe, true); }),
    (joining || session.registration) && h('p', {}, joining ? 'Already have an account? ' : 'New here? ', h('a', { href: other }, joining ? 'Sign in' : 'Create an account'))) };
}

// ---- The bar at the bottom ----
const bar = document.getElementById('player');
let barTrack = null;
function drawBar() {
  const { track } = player;
  if (!track) return;
  if (barTrack !== track.id) {
    barTrack = track.id;
    const step = (by, name, label) => h('button', { type: 'button', class: 'plain-press', 'aria-label': label, onclick: () => player.step(by) }, icon(name));
    bar.replaceChildren(
      h('div', { class: 'transport' }, step(-1, 'prev', 'Previous track'), pressButton(track), step(1, 'next', 'Next track')),
      h('div', { class: 'names' }, h('a', { class: 'title', href: track.url }, track.title), h('a', { href: `/${track.user.handle}` }, track.user.name)),
      h('span', { class: 'time', id: 'now' }, '0:00'), waveform(track), h('span', { class: 'time' }, clock(track.duration)),
      h('input', { type: 'range', class: 'volume', min: 0, max: 1, step: 0.01, 'aria-label': 'Volume', value: player.level, oninput: (e) => player.setVolume(Number(e.target.value)) }));
    bar.hidden = false;
    document.body.classList.add('has-player');
  }
}
player.addEventListener('change', drawBar);
player.addEventListener('time', () => { const now = document.getElementById('now'); const t = player.track && clock(player.positionOf(player.track) * 1000); if (now && now.textContent !== t) now.textContent = t; });
addEventListener('keydown', (e) => {
  if (e.key !== ' ' || !player.track || e.target.closest('input,textarea,select,button,a,summary,dialog')) return;
  e.preventDefault();
  player.toggle();
});

render();
