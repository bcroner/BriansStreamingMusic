import http from 'node:http';
import path from 'node:path';
import { mkdirSync, readFileSync } from 'node:fs';
import { rm, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { checkTools, processAudio, processImage } from './audio.js';
import { checkPassword, createSession, hashPassword, newId, rateLimiter, sessionUser, sha256, token } from './auth.js';
import { HttpError, fail, readBody, readJson, router, saveBody, sendFile } from './http.js';
import { createFederation, wantsActivity } from './federation.js';
import { escapeXml, slugify, tidy } from './text.js';

export { slugify };

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8' };
const RESERVED = new Set(['api', 'media', 'static', 'embed', 'oembed', 'admin', 'search', 'upload', 'settings', 'activity', 'feed', 'library', 'login', 'join', 'about', 'tag', 'new', 'top', 'help', 'ap', 'nodeinfo', 'favicon.ico', 'robots.txt']);
export const LICENSES = ['all-rights-reserved', 'cc-by', 'cc-by-sa', 'cc-by-nc', 'cc-by-nc-sa', 'cc-by-nd', 'cc-by-nc-nd', 'cc0'];
const REPORT_KINDS = ['copyright', 'abuse', 'spam', 'other'];
const HOUR = 3600_000;
const PAGE = 20;
const IMAGE_LIMIT = 20 * 1024 * 1024;

const VISIBLE = "t.visibility = 'public' AND t.status = 'ready' AND t.removed IS NULL AND u.suspended = 0";
const LOCAL = 't.uri IS NULL';
const TRACK = `SELECT t.*, u.handle, u.name AS user_name, u.avatar AS user_avatar, u.suspended, u.domain, u.actor_uri, u.inbox,
  (SELECT count(*) FROM likes WHERE track_id = t.id) AS likes,
  (SELECT count(*) FROM reposts WHERE track_id = t.id) AS reposts,
  (SELECT count(*) FROM comments WHERE track_id = t.id) AS comments,
  (SELECT group_concat(tag, ' ') FROM tags WHERE track_id = t.id) AS tags,
  EXISTS (SELECT 1 FROM likes WHERE track_id = t.id AND user_id = :me) AS liked,
  EXISTS (SELECT 1 FROM reposts WHERE track_id = t.id AND user_id = :me) AS reposted /*more*/
  FROM tracks t JOIN users u ON u.id = t.user_id`;

function text(value, label, { max, min = 0, lines = false }) {
  if (typeof value !== 'string') fail(400, `${label} must be text.`);
  const clean = tidy(value, { lines });
  if ([...clean].length < min) fail(400, min === 1 ? `${label} can't be empty.` : `${label} needs at least ${min} characters.`);
  if ([...clean].length > max) fail(400, `${label} can be up to ${max} characters.`);
  return clean;
}
const choice = (value, options, label) => (options.includes(value) ? value : fail(400, `${label} must be one of: ${options.join(', ')}.`));

export async function createApp(config) {
  await checkTools(config);
  const dir = Object.fromEntries(['originals', 'streams', 'images', 'incoming'].map((name) => {
    const full = path.join(config.dataDir, name);
    mkdirSync(full, { recursive: true });
    return [name, full];
  }));
  const db = openDb(config.dataDir);
  const limits = rateLimiter();
  const { on, find } = router();
  const listenerSalt = token(); // changes on every restart, so listener hashes can't be tied to an address later
  const indexHtml = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const embedHtml = readFileSync(path.join(PUBLIC, 'embed.html'), 'utf8');
  for (const name of await readdir(dir.incoming)) await rm(path.join(dir.incoming, name), { force: true });

  const file = {
    original: (t) => path.join(dir.originals, t.id),
    stream: (t) => path.join(dir.streams, `${t.id}.m4a`),
    art: (t) => path.join(dir.images, `t-${t.id}.jpg`),
    avatar: (u) => path.join(dir.images, `u-${u.id}.jpg`),
  };

  let federation;
  // ---- Converting uploads, one at a time ----
  const queue = [];
  let working = null;
  async function convert(id) {
    const t = db.get('SELECT * FROM tracks WHERE id = ?', id);
    if (!t) return;
    try {
      const { durationMs, loudness, wave } = await processAudio(config, file.original(t), file.stream(t));
      db.run("UPDATE tracks SET status = 'ready', error = '', duration = ?, loudness = ?, wave = ? WHERE id = ?", durationMs, loudness, wave, id);
      federation.tell.trackChanged(id);
    } catch (error) {
      db.run("UPDATE tracks SET status = 'failed', error = ? WHERE id = ?", error.message, id);
    }
    if (!db.get('SELECT 1 FROM tracks WHERE id = ?', id)) await deleteTrackFiles(t); // deleted while converting
  }
  function enqueue(id) {
    queue.push(id);
    working ||= (async () => {
      while (queue.length) await convert(queue.shift()).catch((error) => console.error('Conversion error', error));
      working = null;
    })();
  }
  const deleteTrackFiles = (t) => Promise.all([file.original(t), file.stream(t), file.art(t)].map((f) => rm(f, { force: true })));

  // ---- Shaping data for the browser ----
  const userCard = (u) => ({ handle: u.handle, name: u.name, server: u.domain || undefined, avatar: u.avatar ? `/media/avatar/${u.id}.jpg?v=${u.avatar}` : null });

  function trackJson(t, me) {
    const owner = me?.id === t.user_id;
    const key = t.visibility === 'private' ? `s=${t.secret}` : '';
    const query = (extra) => { const q = [key, extra].filter(Boolean).join('&'); return q ? `?${q}` : ''; };
    return {
      id: t.id, slug: t.slug, title: t.title, description: t.description, genre: t.genre, license: t.license,
      tags: t.tags ? t.tags.split(' ') : [],
      user: { handle: t.handle, name: t.user_name, server: t.domain || undefined, avatar: t.user_avatar ? `/media/avatar/${t.user_id}.jpg?v=${t.user_avatar}` : null },
      visibility: t.visibility, status: t.status, duration: t.duration, loudness: t.loudness, wave: t.wave,
      art: t.art ? `/media/art/${t.id}.jpg${query(`v=${t.art}`)}` : null,
      stream: t.status === 'ready' ? `/media/stream/${t.id}.m4a${query()}` : null,
      download: t.downloadable || owner ? `/media/original/${t.id}${query()}` : null,
      url: `/${t.handle}/${encodeURIComponent(t.slug)}${query()}`,
      plays: t.plays + t.remote_plays, likes: Math.max(t.likes, t.remote_likes), reposts: Math.max(t.reposts, t.remote_reposts), comments: t.comments,
      ...(t.uri && { original: { server: t.domain, url: t.web_url } }),
      liked: !!t.liked, reposted: !!t.reposted, published: t.published, created: t.created,
      ...(t.removed !== null && { removed: t.removed }),
      ...(t.reposter && { repostedBy: { handle: t.reposter, name: t.reposter_name } }),
      ...(owner && { mine: true, error: t.error, bytes: t.bytes, fileName: t.file_name, downloadable: !!t.downloadable }),
    };
  }

  const tracks = (me, tail, params = {}, more = '') => db.all(`${TRACK.replace('/*more*/', () => more)} ${tail}`, { me: me?.id ?? 0, ...params });
  function trackPage(ctx, tail, params, more) {
    const offset = Math.min(Math.max(0, Math.floor(Number(ctx.query.get('offset')) || 0)), 100_000);
    const rows = tracks(ctx.me, `${tail} LIMIT ${PAGE + 1} OFFSET :offset`, { ...params, offset }, more);
    return { tracks: rows.slice(0, PAGE).map((t) => trackJson(t, ctx.me)), next: rows.length > PAGE ? offset + PAGE : null };
  }

  const mayOpen = (item, ctx) => {
    if (ctx.me && (ctx.me.id === item.user_id || ctx.me.admin)) return true;
    if (item.suspended || (item.removed ?? null) !== null) return false;
    return item.visibility === 'public' || ctx.query.get('s') === item.secret;
  };
  function getTrack(ctx, where = 't.id = :id', params = { id: ctx.params.id }) {
    const [t] = tracks(ctx.me, `WHERE ${where}`, params);
    return t && mayOpen(t, ctx) ? t : fail(404, 'This track does not exist, or it is private.');
  }
  const need = (ctx) => ctx.me || fail(401, 'Sign in first.');
  const needAdmin = (ctx) => (need(ctx).admin ? ctx.me : fail(403, 'Only admins can do this.'));
  function ownTrack(ctx) {
    const me = need(ctx);
    const [t] = tracks(me, 'WHERE t.id = :id', { id: ctx.params.id });
    return t?.user_id === me.id ? t : fail(404, 'This is not one of your tracks.');
  }
  function getUser(handle) {
    const u = db.get('SELECT * FROM users WHERE handle = ? AND suspended = 0', String(handle).toLowerCase());
    return u || fail(404, 'There is no one here by that name.');
  }
  const throttle = (ctx, name, max, ms, who = ctx.me?.id ?? ctx.ip) => {
    if (!limits.hit(`${name}:${who}`, max, ms)) fail(429, 'Too many tries. Wait a while, then try again.');
  };
  function notify(userId, actor, kind, trackId = null, commentId = null) {
    if (userId === actor.id) return;
    if (kind !== 'comment' && db.get('SELECT 1 FROM activity WHERE user_id = ? AND actor_id = ? AND kind = ? AND track_id IS ?', userId, actor.id, kind, trackId)) return;
    db.run('INSERT INTO activity (user_id, actor_id, kind, track_id, comment_id, created) VALUES (?,?,?,?,?,?)', userId, actor.id, kind, trackId, commentId, Date.now());
  }
  function freeSlug(table, userId, title, fallback) {
    const base = slugify(title, fallback);
    let slug = base;
    const reserved = ['sets', 'feed.xml'];
    for (let n = 2; reserved.includes(slug) || db.get(`SELECT 1 FROM ${table} WHERE user_id = ? AND slug = ?`, userId, slug); n++) slug = `${base}-${n}`;
    return slug;
  }

  federation = createFederation({ config, db, on, dir, file, limits, throttle, need, needAdmin, visible: VISIBLE, freeSlug, licenses: LICENSES, notify, deleteTrackFiles, readBody });
  const { tell } = federation;
  for (const t of db.all("SELECT id FROM tracks WHERE status = 'processing' ORDER BY created")) enqueue(t.id);

  // ---- Accounts ----
  const cookie = (value, maxAge) => `session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.publicUrl.startsWith('https:') ? '; Secure' : ''}`;
  const signIn = (ctx, user) => {
    const session = createSession(db, user.id);
    ctx.res.setHeader('Set-Cookie', cookie(session.value, session.maxAge));
    return { me: meJson(user) };
  };
  const meJson = (u) => ({
    ...userCard(u), bio: u.bio, admin: !!u.admin,
    unseen: db.get('SELECT count(*) AS n FROM activity WHERE user_id = ? AND seen = 0', u.id).n,
  });

  on('GET', '/api/session', (ctx) => ({
    me: ctx.me && meJson(ctx.me), siteName: config.siteName, registration: config.registration,
    maxUploadBytes: config.maxUploadBytes, server: federation.enabled ? federation.host : null, licenses: LICENSES,
  }));
  on('POST', '/api/join', async (ctx) => {
    if (!config.registration) fail(403, 'This server is not taking new accounts.');
    throttle(ctx, 'join', 10, HOUR, ctx.ip);
    const body = await readJson(ctx.req);
    const handle = text(body.handle, 'Handle', { min: 2, max: 30 }).toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]+$/.test(handle)) fail(400, 'A handle can use letters a to z, numbers, hyphens and underscores.');
    if (typeof body.password !== 'string' || body.password.length < 10 || body.password.length > 200) fail(400, 'Use a password of at least 10 characters.');
    const name = text(body.name || handle, 'Name', { min: 1, max: 60 });
    const password = await hashPassword(body.password);
    if (RESERVED.has(handle) || db.get('SELECT 1 FROM users WHERE handle = ?', handle) || db.get('SELECT 1 FROM retired_handles WHERE handle = ?', handle)) fail(409, 'That handle is taken.');
    const { lastInsertRowid } = db.run('INSERT INTO users (handle, name, password, created) VALUES (?,?,?,?)', handle, name, password, Date.now());
    return signIn(ctx, db.get('SELECT * FROM users WHERE id = ?', lastInsertRowid));
  });
  on('POST', '/api/login', async (ctx) => {
    const body = await readJson(ctx.req);
    const handle = String(body.handle ?? '').trim().toLowerCase().slice(0, 60);
    throttle(ctx, 'login', 20, HOUR / 4, ctx.ip);
    throttle(ctx, 'login-as', 10, HOUR / 4, `${ctx.ip}:${handle}`);
    const user = db.get('SELECT * FROM users WHERE handle = ? AND domain IS NULL', handle);
    if (!await checkPassword(String(body.password ?? '').slice(0, 200), user?.password)) fail(401, 'That handle and password do not match.');
    if (user.suspended) fail(403, 'This account is suspended. Contact whoever runs this server.');
    return signIn(ctx, user);
  });
  on('POST', '/api/logout', (ctx) => {
    if (ctx.session) db.run('DELETE FROM sessions WHERE token_hash = ?', sha256(ctx.session));
    ctx.res.setHeader('Set-Cookie', cookie('', 0));
    return {};
  });
  on('PATCH', '/api/me', async (ctx) => {
    const me = need(ctx);
    const body = await readJson(ctx.req);
    const name = 'name' in body ? text(body.name, 'Name', { min: 1, max: 60 }) : me.name;
    const bio = 'bio' in body ? text(body.bio, 'Bio', { max: 2000, lines: true }) : me.bio;
    db.run('UPDATE users SET name = ?, bio = ? WHERE id = ?', name, bio, me.id);
    tell.userChanged({ ...me, name, bio });
    return { me: meJson({ ...me, name, bio }) };
  });
  on('POST', '/api/me/password', async (ctx) => {
    const me = need(ctx);
    throttle(ctx, 'password', 10, HOUR);
    const body = await readJson(ctx.req);
    if (typeof body.password !== 'string' || body.password.length < 10 || body.password.length > 200) fail(400, 'Use a password of at least 10 characters.');
    if (!await checkPassword(String(body.current ?? ''), me.password)) fail(403, 'Your current password is not right.');
    db.run('UPDATE users SET password = ? WHERE id = ?', await hashPassword(body.password), me.id);
    db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', me.id, sha256(ctx.session));
    return {};
  });
  on('PUT', '/api/me/avatar', async (ctx) => {
    const me = need(ctx);
    throttle(ctx, 'image', 60, HOUR);
    await saveImage(ctx, file.avatar(me));
    db.run('UPDATE users SET avatar = ? WHERE id = ?', Date.now(), me.id);
    const user = db.get('SELECT * FROM users WHERE id = ?', me.id);
    tell.userChanged(user);
    return { me: meJson(user) };
  });
  on('GET', '/api/me/export', (ctx) => {
    const me = need(ctx);
    const base = ctx.origin;
    ctx.res.setHeader('Content-Disposition', `attachment; filename="${me.handle}-export.json"`);
    const link = (t) => ({ artist: t.handle, title: t.title, url: t.web_url || `${base}/${t.handle}/${encodeURIComponent(t.slug)}` });
    const saved = (table) => db.all(`SELECT t.title, t.slug, t.web_url, u.handle FROM ${table} x JOIN tracks t ON t.id = x.track_id JOIN users u ON u.id = t.user_id WHERE x.user_id = ? AND (${VISIBLE} OR t.user_id = x.user_id) ORDER BY x.created`, me.id).map(link);
    return {
      exported: new Date().toISOString(),
      profile: { handle: me.handle, name: me.name, bio: me.bio, joined: new Date(me.created).toISOString() },
      tracks: tracks(me, 'WHERE t.user_id = :me ORDER BY t.created').map((t) => {
        const { wave, liked, reposted, mine, user, stream, ...rest } = trackJson(t, me);
        return { ...rest, download: base + rest.download, art: rest.art && base + rest.art, url: base + rest.url };
      }),
      playlists: db.all('SELECT * FROM playlists WHERE user_id = ? ORDER BY created', me.id).map((p) => ({
        title: p.title, description: p.description, visibility: p.visibility,
        tracks: db.all(`SELECT t.title, t.slug, t.web_url, u.handle FROM playlist_tracks x JOIN tracks t ON t.id = x.track_id JOIN users u ON u.id = t.user_id WHERE x.playlist_id = ? AND (${VISIBLE} OR t.user_id = ?) ORDER BY x.position`, p.id, me.id).map(link),
      })),
      likes: saved('likes'), reposts: saved('reposts'),
      following: db.all('SELECT u.handle FROM follows f JOIN users u ON u.id = f.target_id WHERE f.user_id = ? ORDER BY f.created', me.id).map((u) => u.handle),
      comments: db.all('SELECT c.body, c.at, c.created, t.title AS track FROM comments c JOIN tracks t ON t.id = c.track_id WHERE c.user_id = ? ORDER BY c.id', me.id),
    };
  });
  on('POST', '/api/me/delete', async (ctx) => {
    const me = need(ctx);
    throttle(ctx, 'password', 10, HOUR);
    const body = await readJson(ctx.req);
    if (!await checkPassword(String(body.password ?? ''), me.password)) fail(403, 'Your password is not right.');
    const mine = db.all('SELECT id FROM tracks WHERE user_id = ?', me.id);
    tell.userDeleted(me);
    db.tx(() => {
      db.run('DELETE FROM users WHERE id = ?', me.id);
      // The name stays taken, so nobody can step into a deleted account's place.
      db.run('INSERT OR IGNORE INTO retired_handles VALUES (?)', me.handle);
    });
    await Promise.all([...mine.map(deleteTrackFiles), rm(file.avatar(me), { force: true })]);
    ctx.res.setHeader('Set-Cookie', cookie('', 0));
    return {};
  });

  // ---- Uploading and editing tracks ----
  async function saveImage(ctx, target) {
    const temp = path.join(dir.incoming, newId());
    try {
      await saveBody(ctx.req, temp, IMAGE_LIMIT, 'Images can be up to 20 MB.');
      await processImage(config, temp, target).catch((error) => fail(400, error.message));
    } finally {
      await rm(temp, { force: true });
    }
  }
  on('POST', '/api/tracks', async (ctx) => {
    const me = need(ctx);
    throttle(ctx, 'upload', 200, HOUR);
    let fileName = 'track';
    try { fileName = path.basename(decodeURIComponent(ctx.req.headers['x-file-name'] || 'track')).slice(0, 200); } catch { fail(400, 'The file name could not be read.'); }
    let limit = config.maxUploadBytes;
    let message = `Files can be up to ${Math.floor(limit / 1048576)} MB.`;
    if (config.quotaBytes) {
      const left = config.quotaBytes - db.get('SELECT coalesce(sum(bytes),0) AS n FROM tracks WHERE user_id = ?', me.id).n;
      if (left < limit) { limit = Math.max(0, left); message = 'This would go over your storage space. Delete a track to make room.'; }
    }
    const id = newId();
    const bytes = await saveBody(ctx.req, file.original({ id }), limit, message);
    const title = text(fileName.replace(/\.[^.]+$/, '').replace(/_/g, ' ').slice(0, 120) || 'Untitled', 'Title', { max: 120 }) || 'Untitled';
    db.run('INSERT INTO tracks (id, user_id, slug, title, secret, bytes, file_name, created) VALUES (?,?,?,?,?,?,?,?)',
      id, me.id, freeSlug('tracks', me.id, title, 'track'), title, token(12), bytes, fileName, Date.now());
    enqueue(id);
    ctx.status = 201;
    return { track: trackJson(tracks(me, 'WHERE t.id = :id', { id })[0], me) };
  });
  on('PATCH', '/api/tracks/:id', async (ctx) => {
    const body = await readJson(ctx.req);
    const t = ownTrack(ctx);
    const next = { ...t };
    if ('title' in body) next.title = text(body.title, 'Title', { min: 1, max: 120 });
    if ('description' in body) next.description = text(body.description, 'Description', { max: 5000, lines: true });
    if ('genre' in body) next.genre = text(body.genre, 'Genre', { max: 40 });
    if ('license' in body) next.license = choice(body.license, LICENSES, 'License');
    if ('visibility' in body) next.visibility = choice(body.visibility, ['public', 'private'], 'Visibility');
    if ('downloadable' in body) next.downloadable = body.downloadable ? 1 : 0;
    if (body.resetSecret) next.secret = token(12);
    let tags = null;
    if ('tags' in body) {
      if (!Array.isArray(body.tags)) fail(400, 'Tags must be a list.');
      tags = [...new Set(body.tags.map((tag) => slugify(text(tag, 'Tag', { max: 40 }), '')).filter(Boolean))];
      if (tags.length > 15) fail(400, 'Use up to 15 tags.');
    }
    if (next.visibility === 'public') next.published ??= Date.now();
    // Until a track is first published its address follows its title; after that, links must keep working.
    if (!t.published && next.title !== t.title) next.slug = freeSlug('tracks', t.user_id, next.title, 'track');
    db.tx(() => {
      db.run('UPDATE tracks SET title=?, slug=?, description=?, genre=?, license=?, visibility=?, downloadable=?, secret=?, published=? WHERE id=?',
        next.title, next.slug, next.description, next.genre, next.license, next.visibility, next.downloadable, next.secret, next.published, t.id);
      if (tags) {
        db.run('DELETE FROM tags WHERE track_id = ?', t.id);
        for (const tag of tags) db.run('INSERT INTO tags VALUES (?,?)', t.id, tag);
      }
    });
    tell.trackChanged(t.id);
    return { track: trackJson(ownTrack(ctx), ctx.me) };
  });
  on('PUT', '/api/tracks/:id/art', async (ctx) => {
    const t = ownTrack(ctx);
    throttle(ctx, 'image', 60, HOUR);
    await saveImage(ctx, file.art(t));
    db.run('UPDATE tracks SET art = ? WHERE id = ?', Date.now(), t.id);
    tell.trackChanged(t.id);
    return { track: trackJson(ownTrack(ctx), ctx.me) };
  });
  on('DELETE', '/api/tracks/:id', async (ctx) => {
    const t = ownTrack(ctx);
    tell.trackDeleted(t);
    db.run('DELETE FROM tracks WHERE id = ?', t.id);
    await deleteTrackFiles(t);
    return {};
  });
  on('GET', '/api/me/tracks', (ctx) => {
    need(ctx);
    const page = trackPage(ctx, 'WHERE t.user_id = :me ORDER BY t.created DESC, t.id');
    const since = Math.floor(Date.now() / HOUR) - 7 * 24;
    for (const t of page.tracks) t.playsThisWeek = db.get('SELECT count(*) AS n FROM plays WHERE track_id = ? AND hour > ?', t.id, since).n;
    return page;
  });

  // ---- Finding things ----
  on('GET', '/api/tracks', (ctx) => {
    const tag = slugify(ctx.query.get('tag') || '', '');
    const filter = tag ? ` AND EXISTS (SELECT 1 FROM tags WHERE track_id = t.id AND tag = :tag)` : '';
    const params = tag ? { tag } : {};
    if (ctx.query.get('sort') === 'top') {
      return trackPage(ctx, `JOIN (SELECT track_id, count(*) AS n FROM plays WHERE hour > :since GROUP BY track_id) p ON p.track_id = t.id
        WHERE ${VISIBLE} AND ${LOCAL}${filter} ORDER BY p.n DESC, t.published DESC, t.id`, { ...params, since: Math.floor(Date.now() / HOUR) - 7 * 24 });
    }
    return trackPage(ctx, `WHERE ${VISIBLE}${tag ? filter : ` AND ${LOCAL}`} ORDER BY t.published DESC, t.id`, params);
  });
  on('GET', '/api/tags', () => ({
    tags: db.all(`SELECT g.tag, count(*) AS n FROM tags g JOIN tracks t ON t.id = g.track_id JOIN users u ON u.id = t.user_id WHERE ${VISIBLE} AND ${LOCAL} GROUP BY g.tag ORDER BY n DESC, g.tag LIMIT 24`),
  }));
  on('GET', '/api/feed', (ctx) => {
    need(ctx);
    // Everything the people you follow posted or reposted, newest first. Nothing is ranked or inserted.
    return trackPage(ctx, `JOIN (
        SELECT id, max(at) AS at, reposter_id FROM (
          SELECT x.id, x.published AS at, NULL AS reposter_id FROM tracks x JOIN follows f ON f.target_id = x.user_id AND f.user_id = :me WHERE x.published IS NOT NULL
          UNION ALL
          SELECT r.track_id, r.created, r.user_id FROM reposts r JOIN follows f ON f.target_id = r.user_id AND f.user_id = :me
        ) GROUP BY id
      ) e ON e.id = t.id LEFT JOIN users ru ON ru.id = e.reposter_id
      WHERE ${VISIBLE} AND (ru.id IS NULL OR ru.suspended = 0) ORDER BY e.at DESC, t.id`, {}, ', ru.handle AS reposter, ru.name AS reposter_name');
  });
  on('GET', '/api/search', (ctx) => {
    const q = (ctx.query.get('q') || '').trim().slice(0, 100);
    if (!q) return { tracks: [], next: null, people: [], playlists: [] };
    const words = q.split(/\s+/).slice(0, 6);
    const params = Object.fromEntries(words.map((w, i) => [`w${i}`, `%${w.replace(/[\\%_]/g, '\\$&')}%`]));
    const all = (...columns) => words.map((_, i) => `(${columns.map((c) => `${c} LIKE :w${i} ESCAPE '\\'`).join(' OR ')})`).join(' AND ');
    const page = trackPage(ctx, `WHERE ${VISIBLE} AND ${all('t.title', 't.genre', 'u.handle', 'u.name', "(SELECT coalesce(group_concat(tag, ' '), '') FROM tags WHERE track_id = t.id)")}
      ORDER BY t.plays DESC, t.published DESC, t.id`, params);
    return {
      ...page,
      people: db.all(`SELECT u.* FROM users u WHERE u.suspended = 0 AND ${all('u.handle', 'u.name')} ORDER BY (SELECT count(*) FROM follows WHERE target_id = u.id) DESC, u.id LIMIT 12`, params).map(userCard),
      playlists: db.all(`SELECT p.title, p.slug, u.handle, u.name FROM playlists p JOIN users u ON u.id = p.user_id WHERE p.visibility = 'public' AND u.suspended = 0 AND ${all('p.title')} ORDER BY p.created DESC LIMIT 12`, params)
        .map((p) => ({ title: p.title, url: `/${p.handle}/sets/${encodeURIComponent(p.slug)}`, user: { handle: p.handle, name: p.name } })),
    };
  });

  // ---- Profiles ----
  on('GET', '/api/users/:handle', async (ctx) => {
    await federation.freshUser(getUser(ctx.params.handle));
    const u = getUser(ctx.params.handle);
    const following = ctx.me && db.get('SELECT * FROM follows WHERE user_id = ? AND target_id = ?', ctx.me.id, u.id);
    const count = (sql) => db.get(sql, u.id).n;
    return { user: {
      ...userCard(u), bio: u.bio, joined: u.created, mine: ctx.me?.id === u.id,
      following: !!following, pending: !!following?.pending,
      ...(u.domain ? { original: { server: u.domain, url: u.web_url } } : { address: federation.enabled ? `@${u.handle}@${federation.host}` : null }),
      counts: {
        followers: count('SELECT count(*) AS n FROM follows f JOIN users x ON x.id = f.user_id WHERE f.target_id = ? AND x.suspended = 0'),
        following: count('SELECT count(*) AS n FROM follows f JOIN users x ON x.id = f.target_id WHERE f.user_id = ? AND x.suspended = 0'),
        tracks: count(`SELECT count(*) AS n FROM tracks t JOIN users u ON u.id = t.user_id WHERE t.user_id = ? AND ${VISIBLE}`),
      },
    } };
  });
  on('GET', '/api/users/:handle/tracks', (ctx) => trackPage(ctx, `WHERE t.user_id = :user AND ${VISIBLE} ORDER BY t.published DESC, t.id`, { user: getUser(ctx.params.handle).id }));
  for (const table of ['likes', 'reposts']) {
    on('GET', `/api/users/:handle/${table}`, (ctx) => trackPage(ctx, `JOIN ${table} x ON x.track_id = t.id AND x.user_id = :user WHERE ${VISIBLE} ORDER BY x.created DESC, t.id`, { user: getUser(ctx.params.handle).id }));
  }
  on('GET', '/api/users/:handle/followers', (ctx) => ({ people: db.all('SELECT x.* FROM follows f JOIN users x ON x.id = f.user_id WHERE f.target_id = ? AND x.suspended = 0 ORDER BY f.created DESC LIMIT 500', getUser(ctx.params.handle).id).map(userCard) }));
  on('GET', '/api/users/:handle/following', (ctx) => ({ people: db.all('SELECT x.* FROM follows f JOIN users x ON x.id = f.target_id WHERE f.user_id = ? AND x.suspended = 0 ORDER BY f.created DESC LIMIT 500', getUser(ctx.params.handle).id).map(userCard) }));
  on('PUT', '/api/users/:handle/follow', (ctx) => {
    const me = need(ctx);
    const u = getUser(ctx.params.handle);
    if (u.id === me.id) fail(400, "You can't follow yourself.");
    throttle(ctx, 'social', 600, HOUR);
    if (u.domain && !federation.enabled) fail(400, 'Connections to other servers are turned off here.');
    const created = Date.now();
    if (db.run('INSERT OR IGNORE INTO follows (user_id, target_id, created, pending) VALUES (?,?,?,?)', me.id, u.id, created, u.domain ? 1 : 0).changes) {
      if (u.domain) tell.follow(me, u, created, true); else notify(u.id, me, 'follow');
    }
    return { following: true, pending: !!db.get('SELECT pending FROM follows WHERE user_id = ? AND target_id = ?', me.id, u.id)?.pending };
  });
  on('DELETE', '/api/users/:handle/follow', (ctx) => {
    const me = need(ctx);
    const u = getUser(ctx.params.handle);
    const old = db.get('SELECT * FROM follows WHERE user_id = ? AND target_id = ?', me.id, u.id);
    db.run('DELETE FROM follows WHERE user_id = ? AND target_id = ?', me.id, u.id);
    if (old) tell.follow(me, u, old.created, false);
    return { following: false };
  });

  // ---- One track ----
  on('GET', '/api/tracks/:id', (ctx) => ({ track: trackJson(getTrack(ctx), ctx.me) }));
  on('GET', '/api/users/:handle/tracks/:slug', async (ctx) => {
    const find = () => getTrack(ctx, 'u.handle = :handle AND t.slug = :slug', { handle: ctx.params.handle.toLowerCase(), slug: ctx.params.slug });
    await federation.freshTrack(find());
    return { track: trackJson(find(), ctx.me) };
  });
  for (const [table, verb] of [['likes', 'like'], ['reposts', 'repost']]) {
    const count = (t) => Math.max(db.get(`SELECT count(*) AS n FROM ${table} WHERE track_id = ?`, t.id).n, db.get(`SELECT remote_${table} AS n FROM tracks WHERE id = ?`, t.id).n);
    // The other server's total only comes with its next update, so keep it in step until then.
    const adjust = (t, by) => { if (t.uri) db.run(`UPDATE tracks SET remote_${table} = max(0, remote_${table} + ?) WHERE id = ?`, by, t.id); };
    on('PUT', `/api/tracks/:id/${verb}`, (ctx) => {
      const me = need(ctx);
      const t = getTrack(ctx);
      if (verb === 'repost' && t.visibility === 'private') fail(400, "Private tracks can't be reposted.");
      throttle(ctx, 'social', 600, HOUR);
      const created = Date.now();
      if (db.run(`INSERT OR IGNORE INTO ${table} VALUES (?,?,?)`, me.id, t.id, created).changes) {
        adjust(t, 1);
        if (!t.uri) notify(t.user_id, me, verb, t.id);
        if (t.visibility === 'public') tell[verb](me, t, created, true);
      }
      return { on: true, count: count(t) };
    });
    on('DELETE', `/api/tracks/:id/${verb}`, (ctx) => {
      const me = need(ctx);
      const t = getTrack(ctx);
      const old = db.get(`SELECT * FROM ${table} WHERE user_id = ? AND track_id = ?`, me.id, t.id);
      db.run(`DELETE FROM ${table} WHERE user_id = ? AND track_id = ?`, me.id, t.id);
      if (old) {
        adjust(t, -1);
        if (t.visibility === 'public') tell[verb](me, t, old.created, false);
      }
      return { on: false, count: count(t) };
    });
  }
  on('POST', '/api/tracks/:id/play', (ctx) => {
    const t = getTrack(ctx);
    if (ctx.me?.id === t.user_id) return { counted: false };
    const listener = sha256(`${listenerSalt}:${ctx.me ? `u${ctx.me.id}` : ctx.ip}`).slice(0, 24);
    // At most one play per listener, per track, per hour.
    const counted = db.run('INSERT OR IGNORE INTO plays VALUES (?,?,?)', t.id, Math.floor(Date.now() / HOUR), listener).changes > 0;
    if (counted) db.run('UPDATE tracks SET plays = plays + 1 WHERE id = ?', t.id);
    return { counted };
  });

  const COMMENT = 'SELECT c.*, u.handle, u.name, u.avatar, u.id AS uid FROM comments c JOIN users u ON u.id = c.user_id';
  const commentJson = (c, ctx, t) => ({
    id: c.id, at: c.at, body: c.body, created: c.created, user: userCard({ ...c, id: c.uid }),
    removable: !!ctx.me && (ctx.me.id === c.user_id || ctx.me.id === t.user_id || !!ctx.me.admin),
  });
  on('GET', '/api/tracks/:id/comments', (ctx) => {
    const t = getTrack(ctx);
    return { comments: db.all(`${COMMENT} WHERE c.track_id = ? AND u.suspended = 0 ORDER BY c.id DESC LIMIT 1000`, t.id).sort((a, b) => a.at - b.at || a.id - b.id).map((c) => commentJson(c, ctx, t)) };
  });
  on('POST', '/api/tracks/:id/comments', async (ctx) => {
    const me = need(ctx);
    const body = await readJson(ctx.req);
    const t = getTrack(ctx);
    throttle(ctx, 'comment', 60, HOUR / 4);
    const words = text(body.body, 'Comment', { min: 1, max: 500 });
    const at = Math.min(Math.max(0, Math.round(Number(body.at) || 0)), t.duration);
    const { lastInsertRowid } = db.run('INSERT INTO comments (track_id, user_id, at, body, created) VALUES (?,?,?,?,?)', t.id, me.id, at, words, Date.now());
    if (!t.uri) notify(t.user_id, me, 'comment', t.id, lastInsertRowid);
    const c = db.get(`${COMMENT} WHERE c.id = ?`, lastInsertRowid);
    tell.comment(me, c, t);
    ctx.status = 201;
    return { comment: commentJson(c, ctx, t) };
  });
  on('DELETE', '/api/comments/:id', (ctx) => {
    const me = need(ctx);
    const c = db.get('SELECT c.*, t.user_id AS owner FROM comments c JOIN tracks t ON t.id = c.track_id WHERE c.id = ?', ctx.params.id);
    if (!c || !(me.id === c.user_id || me.id === c.owner || me.admin)) fail(404, 'This comment is not yours to remove.');
    db.run('DELETE FROM comments WHERE id = ?', c.id);
    tell.commentDeleted(c, tracks(me, 'WHERE t.id = :id', { id: c.track_id })[0]);
    return {};
  });
  on('GET', '/api/activity', (ctx) => {
    const me = need(ctx);
    const rows = db.all(`SELECT a.*, u.handle, u.name, u.avatar, u.id AS uid, t.title, t.slug, o.handle AS owner, c.body, c.at FROM activity a
      JOIN users u ON u.id = a.actor_id LEFT JOIN tracks t ON t.id = a.track_id LEFT JOIN users o ON o.id = t.user_id LEFT JOIN comments c ON c.id = a.comment_id
      WHERE a.user_id = ? AND u.suspended = 0 ORDER BY a.id DESC LIMIT 100`, me.id);
    db.run('UPDATE activity SET seen = 1 WHERE user_id = ? AND seen = 0', me.id);
    return { activity: rows.map((a) => ({
      kind: a.kind, created: a.created, seen: !!a.seen, user: userCard({ ...a, id: a.uid }), body: a.body, at: a.at,
      track: a.title === null ? null : { title: a.title, url: `/${a.owner}/${encodeURIComponent(a.slug)}` },
    })) };
  });

  // ---- Playlists ----
  const PLAYLIST = `SELECT p.*, u.handle, u.name, u.suspended, (SELECT count(*) FROM playlist_tracks x JOIN tracks t ON t.id = x.track_id JOIN users u ON u.id = t.user_id WHERE x.playlist_id = p.id AND ${VISIBLE}) AS n
    FROM playlists p JOIN users u ON u.id = p.user_id`;
  const playlistJson = (p, me) => ({
    id: p.id, title: p.title, description: p.description, visibility: p.visibility, count: p.n, mine: me?.id === p.user_id,
    user: { handle: p.handle, name: p.name },
    url: `/${p.handle}/sets/${encodeURIComponent(p.slug)}${p.visibility === 'private' ? `?s=${p.secret}` : ''}`,
  });
  function fullPlaylist(ctx, p) {
    const list = tracks(ctx.me, `JOIN playlist_tracks x ON x.track_id = t.id AND x.playlist_id = :p WHERE (${VISIBLE} OR t.user_id = :me) ORDER BY x.position, t.id`, { p: p.id });
    return { playlist: { ...playlistJson(p, ctx.me), tracks: list.map((t) => trackJson(t, ctx.me)) } };
  }
  function ownPlaylist(ctx) {
    const p = db.get(`${PLAYLIST} WHERE p.id = ?`, ctx.params.id);
    return p?.user_id === need(ctx).id ? p : fail(404, 'This is not one of your playlists.');
  }
  on('GET', '/api/me/playlists', (ctx) => ({
    playlists: db.all(`${PLAYLIST} WHERE p.user_id = ? ORDER BY p.created DESC`, need(ctx).id).map((p) => ({
      ...playlistJson(p, ctx.me), has: !!db.get('SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?', p.id, ctx.query.get('track') || ''),
    })),
  }));
  on('GET', '/api/users/:handle/playlists', (ctx) => {
    const u = getUser(ctx.params.handle);
    return { playlists: db.all(`${PLAYLIST} WHERE p.user_id = ? AND (p.visibility = 'public' OR p.user_id = ?) ORDER BY p.created DESC`, u.id, ctx.me?.id ?? 0).map((p) => playlistJson(p, ctx.me)) };
  });
  on('GET', '/api/users/:handle/playlists/:slug', (ctx) => {
    const p = db.get(`${PLAYLIST} WHERE u.handle = ? AND p.slug = ?`, ctx.params.handle.toLowerCase(), ctx.params.slug);
    return p && mayOpen(p, ctx) ? fullPlaylist(ctx, p) : fail(404, 'This playlist does not exist, or it is private.');
  });
  on('POST', '/api/playlists', async (ctx) => {
    const me = need(ctx);
    const body = await readJson(ctx.req);
    throttle(ctx, 'playlist', 100, HOUR);
    const title = text(body.title, 'Title', { min: 1, max: 120 });
    const visibility = choice(body.visibility ?? 'public', ['public', 'private'], 'Visibility');
    ctx.params.id = newId();
    db.run('INSERT INTO playlists (id, user_id, slug, title, visibility, secret, created) VALUES (?,?,?,?,?,?,?)', ctx.params.id, me.id, freeSlug('playlists', me.id, title, 'playlist'), title, visibility, token(12), Date.now());
    ctx.status = 201;
    return fullPlaylist(ctx, ownPlaylist(ctx));
  });
  on('PATCH', '/api/playlists/:id', async (ctx) => {
    const body = await readJson(ctx.req);
    const p = ownPlaylist(ctx);
    const title = 'title' in body ? text(body.title, 'Title', { min: 1, max: 120 }) : p.title;
    const description = 'description' in body ? text(body.description, 'Description', { max: 5000, lines: true }) : p.description;
    const visibility = 'visibility' in body ? choice(body.visibility, ['public', 'private'], 'Visibility') : p.visibility;
    db.tx(() => {
      db.run('UPDATE playlists SET title = ?, description = ?, visibility = ? WHERE id = ?', title, description, visibility, p.id);
      if ('order' in body) {
        if (!Array.isArray(body.order)) fail(400, 'Order must be a list of track ids.');
        body.order.forEach((id, i) => db.run('UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND track_id = ?', i, p.id, String(id)));
      }
    });
    return fullPlaylist(ctx, ownPlaylist(ctx));
  });
  on('DELETE', '/api/playlists/:id', (ctx) => { db.run('DELETE FROM playlists WHERE id = ?', ownPlaylist(ctx).id); return {}; });
  on('PUT', '/api/playlists/:id/tracks/:track', (ctx) => {
    const p = ownPlaylist(ctx);
    const t = getTrack(ctx, 't.id = :id', { id: ctx.params.track });
    if (db.get('SELECT count(*) AS n FROM playlist_tracks WHERE playlist_id = ?', p.id).n >= 1000) fail(400, 'A playlist can hold up to 1,000 tracks.');
    db.run('INSERT OR IGNORE INTO playlist_tracks VALUES (?, ?, (SELECT coalesce(max(position), -1) + 1 FROM playlist_tracks WHERE playlist_id = ?))', p.id, t.id, p.id);
    return { has: true };
  });
  on('DELETE', '/api/playlists/:id/tracks/:track', (ctx) => {
    db.run('DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?', ownPlaylist(ctx).id, ctx.params.track);
    return { has: false };
  });

  // ---- Reports and moderation ----
  on('POST', '/api/tracks/:id/report', async (ctx) => {
    const body = await readJson(ctx.req);
    const t = getTrack(ctx);
    throttle(ctx, 'report', 10, HOUR);
    const kind = choice(body.kind, REPORT_KINDS, 'Reason');
    const words = text(body.body, 'Details', { min: 10, max: 5000, lines: true });
    const contact = text(body.contact ?? '', 'Contact', { max: 200 });
    if (kind === 'copyright' && !contact) fail(400, 'A copyright report needs a way to reach you.');
    db.run('INSERT INTO reports (track_id, reporter_id, kind, body, contact, created) VALUES (?,?,?,?,?,?)', t.id, ctx.me?.id ?? null, kind, words, contact, Date.now());
    ctx.status = 201;
    return {};
  });
  on('GET', '/api/admin/reports', (ctx) => {
    needAdmin(ctx);
    return { reports: db.all(`SELECT r.*, t.title, t.slug, t.removed, u.handle, u.suspended, x.handle AS reporter FROM reports r JOIN tracks t ON t.id = r.track_id JOIN users u ON u.id = t.user_id
      LEFT JOIN users x ON x.id = r.reporter_id ORDER BY r.closed IS NOT NULL, r.id DESC LIMIT 200`).map((r) => ({
      id: r.id, kind: r.kind, body: r.body, contact: r.contact, created: r.created, closed: !!r.closed, reporter: r.reporter,
      track: { id: r.track_id, title: r.title, url: `/${r.handle}/${encodeURIComponent(r.slug)}`, removed: r.removed, owner: r.handle, ownerSuspended: !!r.suspended },
    })) };
  });
  on('POST', '/api/admin/reports/:id/close', (ctx) => { needAdmin(ctx); db.run('UPDATE reports SET closed = ? WHERE id = ?', Date.now(), ctx.params.id); return {}; });
  on('POST', '/api/admin/tracks/:id/remove', async (ctx) => {
    needAdmin(ctx);
    const reason = text((await readJson(ctx.req)).reason, 'Reason', { min: 1, max: 500 });
    db.run('UPDATE tracks SET removed = ? WHERE id = ?', reason, ctx.params.id);
    tell.trackChanged(ctx.params.id);
    return {};
  });
  on('POST', '/api/admin/tracks/:id/restore', (ctx) => { needAdmin(ctx); db.run('UPDATE tracks SET removed = NULL WHERE id = ?', ctx.params.id); tell.trackChanged(ctx.params.id); return {}; });
  for (const [verb, value] of [['suspend', 1], ['unsuspend', 0]]) {
    on('POST', `/api/admin/users/:handle/${verb}`, (ctx) => {
      const me = needAdmin(ctx);
      if (ctx.params.handle === me.handle) fail(400, "You can't suspend yourself.");
      db.run('UPDATE users SET suspended = ? WHERE handle = ?', value, ctx.params.handle);
      for (const t of db.all('SELECT t.id FROM tracks t JOIN users u ON u.id = t.user_id WHERE u.handle = ?', ctx.params.handle)) tell.trackChanged(t.id);
      return {};
    });
  }

  // ---- Audio, pictures and pages ----
  const cacheFor = (t) => (t.visibility === 'public' ? 'public, max-age=3600' : 'private, no-store');
  on('GET', '/media/stream/:id.m4a', async (ctx) => {
    const t = getTrack(ctx);
    if (t.status !== 'ready') fail(404, 'This track is still being converted.');
    if (t.uri) { await federation.relay(ctx, t); return; }
    await sendFile(ctx.req, ctx.res, file.stream(t), { 'Content-Type': 'audio/mp4', 'Cache-Control': cacheFor(t) });
  });
  on('GET', '/media/original/:id', async (ctx) => {
    const t = getTrack(ctx);
    if (t.uri || (!t.downloadable && t.user_id !== ctx.me?.id)) fail(403, 'The artist has not turned on downloads for this track.');
    const ascii = t.file_name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    const encoded = encodeURIComponent(t.file_name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    await sendFile(ctx.req, ctx.res, file.original(t), {
      'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store',
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    });
  });
  on('GET', '/media/art/:id.jpg', async (ctx) => {
    const t = getTrack(ctx);
    await sendFile(ctx.req, ctx.res, file.art(t), { 'Content-Type': 'image/jpeg', 'Cache-Control': cacheFor(t) });
  });
  on('GET', '/media/avatar/:id.jpg', (ctx) => {
    if (!/^\d+$/.test(ctx.params.id)) fail(404, 'Not found.');
    return sendFile(ctx.req, ctx.res, file.avatar(ctx.params), { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' }).then(() => undefined);
  });
  on('GET', '/static/:name', (ctx) => sendStatic(ctx, ctx.params.name));
  on('GET', '/static/fonts/:name', (ctx) => sendStatic(ctx, `fonts/${ctx.params.name}`));
  on('GET', '/favicon.ico', (ctx) => sendStatic(ctx, 'icon.svg'));
  on('GET', '/robots.txt', (ctx) => ctx.send(200, 'text/plain', 'User-agent: *\nDisallow: /api/\nDisallow: /media/\n'));
  async function sendStatic(ctx, name) {
    const type = TYPES[path.extname(name)];
    if (!type || !/^(fonts\/)?[\w.-]+$/.test(name)) fail(404, 'Not found.');
    await sendFile(ctx.req, ctx.res, path.join(PUBLIC, name), { 'Content-Type': type, 'Cache-Control': name.startsWith('fonts/') ? 'public, max-age=31536000' : 'no-cache' });
  }

  on('GET', '/:handle/feed.xml', (ctx) => {
    const u = getUser(ctx.params.handle);
    if (u.domain) fail(404, "This artist's feed is on their own server.");
    const list = tracks(null, `WHERE t.user_id = :user AND ${VISIBLE} ORDER BY t.published DESC, t.id LIMIT 200`, { user: u.id });
    const sizes = new Map(list.map((t) => [t.id, Math.round(t.duration / 1000 * config.bitrate * 125)]));
    const x = escapeXml;
    const home = `${ctx.origin}/${u.handle}`;
    ctx.send(200, 'application/rss+xml; charset=utf-8', `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>${x(u.name)}</title><link>${x(home)}</link><description>${x(u.bio || `Tracks by ${u.name}`)}</description>
<atom:link href="${x(home)}/feed.xml" rel="self" type="application/rss+xml"/>
<itunes:author>${x(u.name)}</itunes:author>${u.avatar ? `\n<itunes:image href="${x(`${ctx.origin}/media/avatar/${u.id}.jpg`)}"/>` : ''}
${list.map((t) => { const j = trackJson(t); return `<item>
<title>${x(t.title)}</title><link>${x(ctx.origin + j.url)}</link><guid isPermaLink="false">${t.id}</guid>
<pubDate>${new Date(t.published).toUTCString()}</pubDate><description>${x(t.description)}</description>
<enclosure url="${x(ctx.origin + j.stream)}" length="${sizes.get(t.id)}" type="audio/mp4"/>
<itunes:duration>${Math.round(t.duration / 1000)}</itunes:duration>${t.art ? `<itunes:image href="${x(ctx.origin + j.art)}"/>` : ''}
</item>`; }).join('\n')}
</channel>
</rss>`);
  });
  const embedCode = (ctx, t) => `<iframe src="${escapeXml(`${ctx.origin}/embed/${t.id}${t.visibility === 'private' ? `?s=${t.secret}` : ''}`)}" width="100%" height="152" style="border:0" allow="autoplay" title="${escapeXml(`${t.title} by ${t.user_name}`)}"></iframe>`;
  on('GET', '/oembed', (ctx) => {
    let target;
    try { target = new URL(ctx.query.get('url') || ''); } catch { fail(400, 'Pass the address of a track as url.'); }
    const match = /^\/([^/]+)\/([^/]+)$/.exec(target.pathname);
    if (target.origin !== ctx.origin || !match) fail(404, 'That is not a track on this server.');
    let slug;
    try { slug = decodeURIComponent(match[2]); } catch { fail(404, 'That is not a track on this server.'); }
    const t = getTrack({ ...ctx, me: null, query: target.searchParams }, 'u.handle = :handle AND t.slug = :slug', { handle: match[1].toLowerCase(), slug });
    if (t.uri) fail(404, 'That track is on another server.');
    return { version: '1.0', type: 'rich', provider_name: config.siteName, provider_url: ctx.origin, title: t.title, author_name: t.user_name, author_url: `${ctx.origin}/${t.handle}`, width: 640, height: 152, html: embedCode(ctx, t) };
  });
  on('GET', '/embed/:id', (ctx) => {
    ctx.res.setHeader('Content-Security-Policy', CSP.replace("frame-ancestors 'none'", 'frame-ancestors *'));
    ctx.res.removeHeader('X-Frame-Options');
    ctx.send(200, 'text/html; charset=utf-8', embedHtml);
  });

  // Every other address is a page of the app. Known tracks and people also get tags for link previews.
  const redirect = (ctx, to) => { ctx.res.writeHead(302, { Location: to, Vary: 'Accept', 'Content-Length': 0 }).end(); };
  function page(ctx) {
    ctx.res.setHeader('Vary', 'Accept');
    const parts = ctx.path.split('/').filter(Boolean);
    let status = 200;
    let title = config.siteName;
    let meta = '';
    const tag = (property, content) => `<meta property="${property}" content="${escapeXml(content)}">\n`;
    try {
      if (parts.length === 2 && !RESERVED.has(parts[0])) {
        const t = getTrack(ctx, 'u.handle = :handle AND t.slug = :slug', { handle: parts[0].toLowerCase(), slug: parts[1] });
        if (federation.enabled && !t.uri && t.visibility === 'public' && wantsActivity(ctx.req)) return redirect(ctx, federation.trackUri(t));
        const j = trackJson(t, ctx.me);
        title = `${t.title} by ${t.user_name}`;
        meta = tag('og:type', 'music.song') + tag('og:title', title) + tag('og:description', t.description.slice(0, 200)) + tag('og:url', ctx.origin + j.url)
          + (j.art ? tag('og:image', ctx.origin + j.art) : '')
          + `<link rel="alternate" type="application/json+oembed" href="${escapeXml(`${ctx.origin}/oembed?url=${encodeURIComponent(ctx.origin + j.url)}`)}">\n`;
        if (t.uri) meta += `<link rel="canonical" href="${escapeXml(t.web_url)}">\n`;
        else if (federation.enabled && t.visibility === 'public') meta += `<link rel="alternate" type="application/activity+json" href="${escapeXml(federation.trackUri(t))}">\n`;
        if (t.visibility === 'private') meta += '<meta name="robots" content="noindex">\n';
      } else if (parts.length === 1 && !RESERVED.has(parts[0])) {
        const u = getUser(parts[0]);
        if (federation.enabled && !u.domain && wantsActivity(ctx.req)) return redirect(ctx, federation.actorUri(u));
        title = u.name;
        meta = tag('og:type', 'profile') + tag('og:title', u.name) + tag('og:description', u.bio.slice(0, 200))
          + (u.domain ? `<link rel="canonical" href="${escapeXml(u.web_url)}">\n` : `<link rel="alternate" type="application/rss+xml" href="/${u.handle}/feed.xml">\n`)
          + (federation.enabled && !u.domain ? `<link rel="alternate" type="application/activity+json" href="${escapeXml(federation.actorUri(u))}">\n` : '');
      }
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      status = error.status;
    }
    const heading = title === config.siteName ? title : `${title} | ${config.siteName}`;
    return ctx.send(status, 'text/html; charset=utf-8', indexHtml.replace('<!--head-->', () => `<title>${escapeXml(heading)}</title>\n${meta}`));
  }

  // ---- The server itself ----
  const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob:; media-src 'self'; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  const server = http.createServer({ requestTimeout: 0, headersTimeout: 60_000 }, (req, res) => { handle(req, res); });
  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      let url, pathName;
      try { url = new URL(req.url, 'http://x'); pathName = decodeURIComponent(url.pathname); } catch { fail(400, 'That address could not be read.'); }
      const forwarded = config.trustProxy ? req.headers['x-forwarded-for']?.split(',').pop().trim() : '';
      const session = /(?:^|;\s*)session=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
      const host = /^[\w.:[\]-]+$/.test(req.headers.host || '') ? req.headers.host : 'localhost';
      const ctx = {
        req, res, path: pathName, query: url.searchParams, params: {}, session, me: sessionUser(db, session),
        ip: forwarded || req.socket.remoteAddress, origin: config.publicUrl || `http://${host}`, status: 200,
        send(status, type, body) { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'Content-Length': Buffer.byteLength(body) }).end(req.method === 'HEAD' ? undefined : body); },
      };
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      // Other sites can't add this header without permission we never give, so they can't act as a signed-in visitor.
      // Messages from other servers don't use cookies; their signature is checked instead.
      if (method !== 'GET' && !pathName.startsWith('/ap/') && req.headers['x-requested-with'] !== 'bsm') fail(403, 'Add the header X-Requested-With: bsm.');
      const route = find(method, pathName);
      if (route) {
        ctx.params = route.params;
        const result = await route.handler(ctx);
        if (result !== undefined && !res.headersSent) {
          const body = JSON.stringify(result);
          res.writeHead(ctx.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) }).end(method !== req.method ? undefined : body);
        }
      } else if (method === 'GET' && !/^\/(api|media|static|ap|\.well-known)\//.test(pathName)) page(ctx);
      else fail(404, 'Not found.');
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (req.destroyed && !req.complete) return;
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(req.method, req.url?.split('?')[0], error);
      for (const name of ['Content-Disposition', 'ETag', 'Accept-Ranges']) res.removeHeader(name);
      const body = JSON.stringify({ error: status === 500 ? 'Something broke on the server. Try again.' : error.message });
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(!req.complete && { Connection: 'close' }) }).end(body);
    }
  }
  const sweep = setInterval(() => {
    db.run('DELETE FROM sessions WHERE expires < ?', Date.now());
    db.run('DELETE FROM plays WHERE hour < ?', Math.floor(Date.now() / HOUR) - 30 * 24);
  }, HOUR);
  sweep.unref();

  return {
    server, db, federation,
    idle: async () => { while (working || federation.busy()) await Promise.all([working, federation.settle()]); },
    async close() {
      clearInterval(sweep);
      limits.stop();
      queue.length = 0;
      await federation.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await working;
      db.close();
    },
  };
}
