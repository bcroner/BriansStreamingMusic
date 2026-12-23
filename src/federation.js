// Lets separate servers follow, play and comment on each other's tracks, using ActivityPub.
//
// People and tracks from other servers are kept in the same tables as local ones. A row with a
// `domain` (people) or `uri` (tracks, comments) belongs to someone else's server, which stays in charge of it.
//
// The rule that keeps this honest: a server may only speak for itself. Something is believed when it
// came signed by its own author, or was fetched from its own address, and never on a third party's word.
import { generateKeyPairSync } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { newId, token } from './auth.js';
import { fail } from './http.js';
import { processImage, WAVE_BINS } from './audio.js';
import { RemoteError, checkUrl, open, parseSignature, readAll, signedHeaders } from './remote.js';
import { cut, htmlToText, slugify, textToHtml, tidy } from './text.js';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const AP_TYPE = 'application/activity+json; charset=utf-8';
const ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"';
const CONTEXT = ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1', {
  bsm: 'https://github.com/bcroner/BriansStreamingMusic/ns#', Hashtag: 'as:Hashtag', manuallyApprovesFollowers: 'as:manuallyApprovesFollowers',
}];
const ACTORS = ['Person', 'Service', 'Group', 'Organization', 'Application'];
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RETRY = [1, 5, 30, 120, 360, 720, 1440].map((m) => m * MINUTE);
const PAGE = 20;
const SHOWN_COMMENTS = 200;

const list = (value) => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);
const idOf = (value) => (typeof value === 'string' ? value : typeof value?.id === 'string' ? value.id : '');
const isPublic = (object) => [...list(object.to), ...list(object.cc)].some((to) => [PUBLIC, 'as:Public', 'Public'].includes(idOf(to)));
const number = (value, min, max) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : null);
const past = (value) => { const time = Date.parse(value); return Number.isFinite(time) ? Math.min(time, Date.now()) : Date.now(); };

export const wantsActivity = (req) => /application\/(activity|ld)\+json/.test(req.headers.accept || '');

export function createFederation({ config, db, on, dir, file, limits, throttle, need, needAdmin, visible, freeSlug, licenses, notify, deleteTrackFiles, readBody }) {
  const base = config.publicUrl;
  const insecure = !!config.insecureFederation; // for tests only: plain http between local ports
  const host = base ? new URL(base).host : '';
  const enabled = !!config.federation;
  const background = new Set();
  const track = (promise) => { const done = promise.catch((error) => { if (!(error instanceof RemoteError)) console.error('Federation error', error.message); }).finally(() => background.delete(done)); background.add(done); return done; };

  // ---- Names and addresses ----
  const actorUri = (u) => u.actor_uri || `${base}/ap/users/${u.handle}`;
  const trackUri = (t) => t.uri || `${base}/ap/tracks/${t.id}`;
  const commentUri = (c) => c.uri || `${base}/ap/comments/${c.id}-${c.created}`;
  const hostOf = (uri) => { try { return checkUrl(uri, insecure).host; } catch { return ''; } };
  const userByUri = (uri) => {
    if (uri.startsWith(`${base}/ap/users/`)) return db.get('SELECT * FROM users WHERE handle = ? AND domain IS NULL AND suspended = 0', uri.slice(base.length + 10));
    return db.get('SELECT * FROM users WHERE actor_uri = ?', uri);
  };
  const TRACK = 'SELECT t.*, u.handle, u.name AS user_name, u.domain, u.actor_uri, u.inbox, u.suspended FROM tracks t JOIN users u ON u.id = t.user_id';
  const trackByUri = (uri) => (uri.startsWith(`${base}/ap/tracks/`)
    ? db.get(`${TRACK} WHERE t.id = ? AND t.uri IS NULL AND ${visible}`, uri.slice(base.length + 11))
    : db.get(`${TRACK} WHERE t.uri = ? AND ${visible}`, uri));
  const commentByUri = (uri) => {
    if (!uri.startsWith(`${base}/ap/comments/`)) return db.get('SELECT * FROM comments WHERE uri = ?', uri);
    const [id, created] = uri.slice(base.length + 13).split('-').map(Number);
    return db.get('SELECT * FROM comments WHERE id = ? AND created = ? AND uri IS NULL', id || 0, created || 0);
  };
  const isBlocked = (domain) => {
    const parts = domain.replace(/:\d+$/, '').split('.');
    return !!db.get('SELECT 1 FROM servers WHERE blocked = 1 AND domain = ?', domain)
      || parts.some((_, i) => db.get('SELECT 1 FROM servers WHERE blocked = 1 AND domain = ?', parts.slice(i).join('.')));
  };

  // ---- Keys ----
  const newKeys = () => generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  function withKeys(u) {
    if (u.private_key) return u;
    const { publicKey, privateKey } = newKeys();
    db.run('UPDATE users SET public_key = ?, private_key = ? WHERE id = ?', publicKey, privateKey, u.id);
    return { ...u, public_key: publicKey, private_key: privateKey };
  }
  let serverKeys;
  function serverActor() {
    if (!serverKeys) {
      serverKeys = db.get("SELECT value FROM meta WHERE name = 'server-keys'")?.value;
      if (!serverKeys) db.run("INSERT INTO meta VALUES ('server-keys', ?)", serverKeys = JSON.stringify(newKeys()));
      serverKeys = JSON.parse(serverKeys);
    }
    return { uri: `${base}/ap/server`, ...serverKeys };
  }

  // ---- Fetching ----
  async function fetchObject(uri) {
    for (let attempt = 0; ; attempt++) {
      const url = checkUrl(uri, insecure);
      if (url.host === host) throw new RemoteError('That is on this server');
      if (isBlocked(url.host)) throw new RemoteError('That server is blocked here');
      if (!limits.hit(`fetch:${url.host}`, 1200, 60 * MINUTE)) throw new RemoteError('Too many requests to that server');
      const me = serverActor();
      const response = await open(url.href, { insecure, headers: (u) => signedHeaders({ method: 'GET', url: u, keyId: `${me.uri}#main-key`, privateKey: me.privateKey, headers: { accept: ACCEPT, 'user-agent': `BriansStreamingMusic (+${base})` } }) });
      const body = await readAll(response, 2_000_000);
      if (response.statusCode !== 200) throw new RemoteError(`The other server answered ${response.statusCode}`, response.statusCode);
      // Without this check, someone could upload a file to a server and have it read as that server's word.
      if (!/^application\/(activity\+json|ld\+json)\b/i.test(response.headers['content-type'] || '')) throw new RemoteError('That page is not something this server understands');
      let object;
      try { object = JSON.parse(body); } catch { throw new RemoteError('The answer could not be read'); }
      if (!object || typeof object.id !== 'string') throw new RemoteError('The answer could not be read');
      if (object.id === response.finalUrl || object.id === uri) { if (hostOf(object.id) === new URL(response.finalUrl).host) return object; throw new RemoteError('That answer came from the wrong server'); }
      if (attempt) throw new RemoteError('The answer gives a different address');
      uri = object.id; // ask again at the address it says is its own
    }
  }

  // ---- People on other servers ----
  function saveActor(a) {
    const domain = hostOf(a.id);
    if (!domain || domain === host || isBlocked(domain)) throw new RemoteError('That account cannot be used here');
    if (!ACTORS.includes(a.type) || typeof a.preferredUsername !== 'string' || !/^[\w.-]{1,64}$/.test(a.preferredUsername)) throw new RemoteError('That is not an account');
    if (hostOf(a.inbox) !== domain) throw new RemoteError('That account has no usable inbox');
    const shared = hostOf(a.endpoints?.sharedInbox) === domain ? a.endpoints.sharedInbox : null;
    const key = a.publicKey;
    if (typeof key?.publicKeyPem !== 'string' || typeof key.id !== 'string' || key.owner !== a.id || hostOf(key.id) !== domain) throw new RemoteError('That account has no usable key');
    const name = cut(tidy(typeof a.name === 'string' && a.name.trim() ? a.name : a.preferredUsername), 60) || a.preferredUsername;
    const bio = cut(tidy(htmlToText(typeof a.summary === 'string' ? a.summary : ''), { lines: true }), 2000);
    const web = list(a.url).map((u) => (typeof u === 'string' ? u : u?.href)).find((u) => hostOf(u)) || a.id;
    const outbox = hostOf(a.outbox) === domain ? a.outbox : null;
    const handle = `${a.preferredUsername.toLowerCase()}@${domain}`;
    const old = db.get('SELECT * FROM users WHERE actor_uri = ?', a.id);
    // The name moved to a new account over there, for example after the old one was deleted.
    const taken = db.get('SELECT id FROM users WHERE handle = ? AND actor_uri <> ?', handle, a.id);
    if (taken) removeUser(taken.id);
    if (old) {
      db.run('UPDATE users SET handle=?, name=?, bio=?, inbox=?, shared_inbox=?, outbox=?, public_key=?, key_id=?, web_url=?, refreshed=? WHERE id=?', handle, name, bio, a.inbox, shared, outbox, key.publicKeyPem, key.id, web, Date.now(), old.id);
    } else {
      db.run("INSERT INTO users (handle, name, bio, password, created, domain, actor_uri, inbox, shared_inbox, outbox, public_key, key_id, web_url, refreshed) VALUES (?,?,?,'',?,?,?,?,?,?,?,?,?,?)", handle, name, bio, Date.now(), domain, a.id, a.inbox, shared, outbox, key.publicKeyPem, key.id, web, Date.now());
      db.run('INSERT OR IGNORE INTO servers (domain) VALUES (?)', domain);
    }
    const u = db.get('SELECT * FROM users WHERE actor_uri = ?', a.id);
    savePicture(a.icon, u.image_url, file.avatar(u), (source, time) => db.run('UPDATE users SET avatar = ?, image_url = ? WHERE id = ?', time, source, u.id));
    return u;
  }
  const fetchActor = async (uri) => saveActor(await fetchObject(uri));
  const getActor = async (uri) => {
    const known = userByUri(uri);
    if (known?.domain && Date.now() - known.refreshed < DAY) return known;
    return fetchActor(uri).catch((error) => { if (known) return known; throw error; });
  };
  function removeUser(id) {
    const tracks = db.all('SELECT * FROM tracks WHERE user_id = ?', id);
    db.run('DELETE FROM users WHERE id = ?', id);
    track(Promise.all([...tracks.map(deleteTrackFiles), rm(file.avatar({ id }), { force: true })]));
  }

  // Pictures are fetched once, re-encoded and served from here, so listeners' browsers only ever talk to this server.
  let pictures = Promise.resolve();
  function savePicture(image, old, target, save) {
    const source = list(image).flatMap((i) => (typeof i === 'string' ? i : list(i?.url).map((u) => (typeof u === 'string' ? u : u?.href)))).find((u) => hostOf(u)) || null;
    if (source === (old || null)) return;
    if (!source) { save(null, 0); track(rm(target, { force: true })); return; }
    pictures = track(pictures.then(async () => {
      const temp = path.join(dir.incoming, newId());
      try {
        const response = await open(source, { insecure });
        const body = await readAll(response, 20 * 1024 * 1024);
        if (response.statusCode !== 200) throw new RemoteError('No picture');
        await writeFile(temp, body);
        await processImage(config, temp, target).catch(() => { throw new RemoteError('Not a picture'); });
        save(source, Date.now());
      } finally { await rm(temp, { force: true }); }
    }));
  }

  // ---- Tracks from other servers ----
  function saveTrack(object, owner) {
    if (object.type !== 'Audio' || idOf(list(object.attributedTo)[0]) !== owner.actor_uri || hostOf(object.id) !== owner.domain) throw new RemoteError('Not a track by this person');
    const old = db.get('SELECT * FROM tracks WHERE uri = ?', object.id);
    if (old && old.user_id !== owner.id) throw new RemoteError('Not a track by this person');
    if (!isPublic(object)) { if (old) removeTrack(old); throw new RemoteError('This track is not public'); }
    const links = [...list(object.url), ...list(object.attachment)].map((l) => (typeof l === 'string' ? { href: l, mediaType: 'text/html' } : { href: l?.href || l?.url, mediaType: l?.mediaType }));
    const audio = links.find((l) => /^audio\/[\w.+-]{1,40}$/.test(l.mediaType || '') && hostOf(l.href));
    if (!audio) throw new RemoteError('This track has nothing to play');
    const web = links.find((l) => l.mediaType === 'text/html' && hostOf(l.href) === owner.domain)?.href || object.id;
    const [, hours, minutes, seconds] = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(object.duration || '') || [];
    const duration = number(object['bsm:duration'], 0, 7 * DAY) ?? Math.min(7 * DAY, Math.round(((Number(hours) || 0) * 3600 + (Number(minutes) || 0) * 60 + (Number(seconds) || 0)) * 1000));
    const title = cut(tidy(String(object.name || '')), 120) || 'Untitled';
    const source = object.source?.mediaType === 'text/plain' && typeof object.source.content === 'string' ? object.source.content : htmlToText(object.content || '');
    const waveform = object['bsm:waveform'];
    const row = {
      title, description: cut(tidy(source, { lines: true }), 5000), genre: cut(tidy(String(object['bsm:genre'] || '')), 40),
      license: licenses.includes(object['bsm:license']) ? object['bsm:license'] : 'all-rights-reserved',
      duration: Math.round(duration), loudness: number(object['bsm:loudness'], -70, 10),
      wave: typeof waveform === 'string' && waveform.length === WAVE_BINS * 4 / 3 * 4 && /^[\w+/]+$/.test(waveform) ? waveform : '',
      stream_url: audio.href, stream_type: audio.mediaType, web_url: web,
      remote_likes: Math.round(number(object.likes?.totalItems, 0, 1e12) ?? 0), remote_reposts: Math.round(number(object.shares?.totalItems, 0, 1e12) ?? 0), remote_plays: Math.round(number(object['bsm:plays'], 0, 1e12) ?? 0),
      comments_url: hostOf(idOf(object.replies)) === owner.domain ? idOf(object.replies) : null, refreshed: Date.now(),
    };
    const tags = [...new Set(list(object.tag).filter((t) => t?.type === 'Hashtag' && typeof t.name === 'string').map((t) => slugify(cut(t.name, 40), '')).filter(Boolean))].slice(0, 15);
    let id = old?.id;
    db.tx(() => {
      const names = Object.keys(row);
      if (id) db.run(`UPDATE tracks SET ${names.map((n) => `${n} = :${n}`).join(', ')} WHERE id = :id`, { ...row, id });
      else {
        id = newId();
        const all = { ...row, id, user_id: owner.id, slug: freeSlug('tracks', owner.id, title, 'track'), secret: token(12), file_name: '', visibility: 'public', status: 'ready', uri: object.id, created: Date.now(), published: past(object.published), refreshed: 0 }; // 0: get its comments when first opened
        db.run(`INSERT INTO tracks (${Object.keys(all).join(', ')}) VALUES (${Object.keys(all).map((n) => `:${n}`).join(', ')})`, all);
      }
      db.run('DELETE FROM tags WHERE track_id = ?', id);
      for (const tag of tags) db.run('INSERT INTO tags VALUES (?,?)', id, tag);
    });
    const saved = db.get('SELECT * FROM tracks WHERE id = ?', id);
    savePicture(object.icon, saved.image_url, file.art(saved), (from, time) => db.run('UPDATE tracks SET art = ?, image_url = ? WHERE id = ?', time, from, id));
    return saved;
  }
  function removeTrack(t) {
    db.run('DELETE FROM tracks WHERE id = ?', t.id);
    track(deleteTrackFiles(t));
  }
  async function fetchTrack(uri) {
    const object = await fetchObject(uri);
    return saveTrack(object, await getActor(idOf(list(object.attributedTo)[0])));
  }

  // ---- Comments from other servers ----
  function saveComment(note, author, t, parent) {
    if (note.type !== 'Note' || idOf(note.attributedTo) !== author.actor_uri || hostOf(note.id) !== author.domain || typeof note.content !== 'string') throw new RemoteError('Not a comment by this person');
    // A direct message that happens to answer a track must never be shown to everyone.
    if (!isPublic(note)) throw new RemoteError('This comment is not public');
    const old = db.get('SELECT * FROM comments WHERE uri = ?', note.id);
    if (old && old.user_id !== author.id) throw new RemoteError('Not a comment by this person');
    let words = tidy(htmlToText(note.content)).replace(/^(?:@[\w.@:-]+\s+)+/, '');
    let at = number(note['bsm:at'], 0, t.duration);
    const stamp = /^(?:(\d+):)?([0-5]?\d):([0-5]\d)\s+(?=\S)/.exec(words); // elsewhere, people can write "1:23 love this"
    if (at === null && stamp) {
      const time = ((Number(stamp[1]) || 0) * 3600 + Number(stamp[2]) * 60 + Number(stamp[3])) * 1000;
      if (time <= t.duration) { at = time; words = words.slice(stamp[0].length); }
    }
    words = cut(words, 500);
    if (!words) throw new RemoteError('Empty comment');
    if (old) { db.run('UPDATE comments SET body = ? WHERE id = ?', words, old.id); return; }
    const { lastInsertRowid } = db.run('INSERT INTO comments (track_id, user_id, at, body, created, uri, synced) VALUES (?,?,?,?,?,?,0)', t.id, author.id, Math.round(at ?? parent?.at ?? 0), words, past(note.published), note.id);
    if (!t.uri) notify(t.user_id, author, 'comment', t.id, lastInsertRowid);
  }
  // Finds what a comment answers: a track, or a comment on one.
  function answered(uri) {
    const t = trackByUri(uri);
    if (t) return { t };
    const parent = commentByUri(uri);
    return parent ? { t: db.get(`${TRACK} WHERE t.id = ? AND ${visible}`, parent.track_id), parent } : {};
  }
  // The artist's own server has the full, moderated list, so a copy of the track takes its comments from there.
  async function syncComments(t, owner) {
    if (!t.comments_url) return;
    // Our own people's comments that have had time to arrive there. If the artist's list lacks one, it was removed.
    const waiting = db.get('SELECT 1 FROM deliveries WHERE domain = ?', owner.domain);
    const arrived = waiting ? [] : db.all('SELECT id FROM comments WHERE track_id = ? AND uri IS NULL AND created < ?', t.id, Date.now() - (config.refreshMs ?? MINUTE)).map((c) => c.id);
    const collection = await fetchObject(t.comments_url);
    const items = list(collection.orderedItems).slice(0, SHOWN_COMMENTS);
    const present = new Set(items.map(idOf));
    let fetches = 20;
    for (const item of items) {
      const uri = idOf(item);
      if (uri.startsWith(`${base}/`)) { const c = commentByUri(uri); if (c?.track_id === t.id) db.run('UPDATE comments SET synced = 1 WHERE id = ?', c.id); continue; }
      const known = db.get('SELECT id FROM comments WHERE uri = ?', uri);
      if (known) { db.run('UPDATE comments SET synced = 1 WHERE id = ?', known.id); continue; }
      try {
        let note = item;
        if (hostOf(uri) !== owner.domain || typeof item === 'string') { if (!hostOf(uri) || fetches-- <= 0) continue; note = await fetchObject(uri); }
        const author = await getActor(idOf(note.attributedTo));
        if (author.suspended || !answered(idOf(note.inReplyTo)).t) continue;
        saveComment(note, author, t);
        db.run('UPDATE comments SET synced = 1 WHERE uri = ?', uri);
      } catch (error) { if (!(error instanceof RemoteError) && !error.code) throw error; }
    }
    if (collection.totalItems !== items.length) return;
    for (const id of arrived) db.run('UPDATE comments SET synced = 1 WHERE id = ?', id);
    for (const c of db.all('SELECT * FROM comments WHERE track_id = ? AND synced = 1', t.id)) if (!present.has(commentUri(c))) db.run('DELETE FROM comments WHERE id = ?', c.id);
  }

  // ---- Keeping copies fresh when someone looks at them ----
  const refreshing = new Map();
  function once(key, run) {
    if (!refreshing.has(key)) refreshing.set(key, track(run().finally(() => refreshing.delete(key))));
    return Promise.race([refreshing.get(key), new Promise((resolve) => setTimeout(resolve, 2500).unref())]);
  }
  async function freshTrack(t) {
    if (!enabled || !t?.uri || Date.now() - t.refreshed < (config.refreshMs ?? 5 * MINUTE)) return;
    db.run('UPDATE tracks SET refreshed = ? WHERE id = ?', Date.now(), t.id);
    await once(`t${t.id}`, async () => {
      const owner = db.get('SELECT * FROM users WHERE id = ?', t.user_id);
      let object;
      try { object = await fetchObject(t.uri); } catch (error) { if ([404, 410].includes(error.status)) removeTrack(t); throw error; }
      await syncComments(saveTrack(object, owner), owner);
    });
  }
  async function backfill(u) {
    if (!u.outbox) return;
    let page = await fetchObject(u.outbox);
    if (!page.orderedItems && page.first) page = typeof page.first === 'string' && hostOf(page.first) === u.domain ? await fetchObject(page.first) : page.first;
    for (const activity of list(page?.orderedItems).slice(0, PAGE).reverse()) {
      if (activity?.type !== 'Create' || activity.object?.type !== 'Audio' || idOf(activity.actor) !== u.actor_uri) continue;
      try { saveTrack(activity.object, u); } catch (error) { if (!(error instanceof RemoteError)) throw error; }
    }
  }
  async function freshUser(u) {
    if (!enabled || !u?.domain || (Date.now() - u.refreshed < 60 * MINUTE && u.listed)) return;
    db.run('UPDATE users SET refreshed = ?, listed = 1 WHERE id = ?', Date.now(), u.id);
    await once(`u${u.id}`, async () => {
      let object;
      try { object = await fetchObject(u.actor_uri); } catch (error) { if (error.status === 410) removeUser(u.id); throw error; }
      await backfill(saveActor(object));
    });
  }

  // Turns "@name@server" or a pasted link into a page here.
  async function resolve(text) {
    const address = /^@?([\w.-]+)@([\w.-]+(?::\d+)?)$/.exec(text.trim());
    let uri = text.trim();
    if (address) {
      const [, name, domain] = address;
      if (domain.toLowerCase() === host) return `/${name.toLowerCase()}`;
      if (isBlocked(domain.toLowerCase())) throw new RemoteError('That server is blocked here');
      const url = `${insecure ? 'http' : 'https'}://${domain}/.well-known/webfinger?resource=${encodeURIComponent(`acct:${name}@${domain}`)}`;
      const response = await open(url, { insecure, headers: { accept: 'application/jrd+json, application/json' } });
      const body = await readAll(response, 100_000);
      if (response.statusCode !== 200) throw new RemoteError('no account', 404);
      let data;
      try { data = JSON.parse(body); } catch { throw new RemoteError('The answer could not be read'); }
      uri = list(data?.links).find((l) => l?.rel === 'self' && /^application\/(activity|ld)\+json/.test(l.type || ''))?.href;
      if (!uri) throw new RemoteError('no account', 404);
    }
    if (hostOf(uri) === host) return new URL(uri).pathname + new URL(uri).search;
    const object = await fetchObject(uri);
    if (ACTORS.includes(object.type)) return `/${saveActor(object).handle}`;
    if (object.type !== 'Audio') throw new RemoteError('That link is not an artist or a track');
    const owner = await getActor(idOf(list(object.attributedTo)[0]));
    if (owner.suspended) throw new RemoteError('That account cannot be used here');
    const t = saveTrack(object, owner);
    return `/${owner.handle}/${encodeURIComponent(t.slug)}`;
  }

  // ---- Describing our own things to other servers ----
  function actorJson(u) {
    const uri = actorUri(u);
    return {
      '@context': CONTEXT, id: uri, type: 'Person', preferredUsername: u.handle, name: u.name, summary: textToHtml(u.bio), url: `${base}/${u.handle}`,
      inbox: `${uri}/inbox`, outbox: `${uri}/outbox`, followers: `${uri}/followers`, following: `${uri}/following`, endpoints: { sharedInbox: `${base}/ap/inbox` },
      manuallyApprovesFollowers: false, discoverable: true, published: new Date(u.created).toISOString(),
      publicKey: { id: `${uri}#main-key`, owner: uri, publicKeyPem: withKeys(u).public_key },
      ...(u.avatar && { icon: { type: 'Image', mediaType: 'image/jpeg', url: `${base}/media/avatar/${u.id}.jpg?v=${u.avatar}` } }),
    };
  }
  function trackObject(t) {
    const uri = trackUri(t);
    const stream = `${base}/media/stream/${t.id}.m4a`;
    const count = (table) => db.get(`SELECT count(*) AS n FROM ${table} WHERE track_id = ?`, t.id).n;
    const seconds = Math.round(t.duration / 1000);
    return {
      id: uri, type: 'Audio', name: t.title, attributedTo: `${base}/ap/users/${t.handle}`,
      content: textToHtml(`${t.title}${t.description ? `\n\n${t.description}` : ''}`), source: { content: t.description, mediaType: 'text/plain' },
      to: [PUBLIC], cc: [`${base}/ap/users/${t.handle}/followers`], published: new Date(t.published).toISOString(), updated: new Date().toISOString(), duration: `PT${seconds}S`,
      url: [{ type: 'Link', mediaType: 'text/html', href: `${base}/${t.handle}/${encodeURIComponent(t.slug)}` }, { type: 'Link', mediaType: 'audio/mp4', href: stream }],
      attachment: [{ type: 'Audio', mediaType: 'audio/mp4', url: stream, name: t.title }],
      ...(t.art && { icon: { type: 'Image', mediaType: 'image/jpeg', url: `${base}/media/art/${t.id}.jpg?v=${t.art}` } }),
      tag: db.all('SELECT tag FROM tags WHERE track_id = ?', t.id).map(({ tag }) => ({ type: 'Hashtag', name: `#${tag.replace(/-/g, '_')}`, href: `${base}/tag/${encodeURIComponent(tag)}` })),
      replies: `${uri}/comments`, likes: { type: 'Collection', totalItems: count('likes') }, shares: { type: 'Collection', totalItems: count('reposts') },
      'bsm:duration': t.duration, 'bsm:waveform': t.wave, 'bsm:genre': t.genre, 'bsm:license': t.license, 'bsm:plays': t.plays, ...(t.loudness !== null && { 'bsm:loudness': t.loudness }),
    };
  }
  function noteObject(c, author, t) {
    const artist = t.actor_uri || `${base}/ap/users/${t.handle}`;
    return {
      id: commentUri(c), type: 'Note', attributedTo: actorUri(author), inReplyTo: trackUri(t), content: textToHtml(c.body), to: [PUBLIC], cc: [artist],
      published: new Date(c.created).toISOString(), url: `${base}/${t.handle}/${encodeURIComponent(t.slug)}`, 'bsm:at': c.at,
      tag: [{ type: 'Mention', href: artist, name: `@${t.handle}` }],
    };
  }
  const createActivity = (t) => ({ id: `${trackUri(t)}/create`, type: 'Create', actor: `${base}/ap/users/${t.handle}`, published: new Date(t.published).toISOString(), to: [PUBLIC], cc: [`${base}/ap/users/${t.handle}/followers`], object: trackObject(t) });

  // ---- Sending ----
  const followerInboxes = (userId) => db.all('SELECT DISTINCT coalesce(u.shared_inbox, u.inbox) AS inbox FROM follows f JOIN users u ON u.id = f.user_id WHERE f.target_id = ? AND u.domain IS NOT NULL', userId).map((r) => r.inbox);
  const listenerInboxes = (trackId) => db.all(`SELECT DISTINCT coalesce(u.shared_inbox, u.inbox) AS inbox FROM users u WHERE u.domain IS NOT NULL AND u.id IN
    (SELECT user_id FROM likes WHERE track_id = :t UNION SELECT user_id FROM reposts WHERE track_id = :t UNION SELECT user_id FROM comments WHERE track_id = :t)`, { t: trackId }).map((r) => r.inbox);
  function send(u, inboxes, activity) {
    const targets = [...new Set(inboxes.filter(Boolean))].filter((inbox) => !isBlocked(hostOf(inbox)));
    if (!targets.length) return;
    const from = withKeys(u);
    const actor = actorUri(u);
    const body = JSON.stringify({ '@context': CONTEXT, id: `${base}/ap/activities/${newId()}`, actor, ...activity });
    for (const inbox of targets) db.run('INSERT INTO deliveries (domain, inbox, key_id, private_key, body, created) VALUES (?,?,?,?,?,?)', hostOf(inbox), inbox, `${actor}#main-key`, from.private_key, body, Date.now());
    pump();
  }
  // One message at a time per server, in order, so a "deleted" can never overtake its "published".
  const busy = new Set();
  let closing = false;
  function pump() {
    if (!enabled || closing) return;
    db.run('DELETE FROM deliveries WHERE created < ?', Date.now() - 7 * DAY);
    for (const { domain } of db.all('SELECT DISTINCT d.domain FROM deliveries d LEFT JOIN servers s ON s.domain = d.domain WHERE coalesce(s.next, 0) <= ?', Date.now())) {
      if (busy.size >= 16) break;
      if (busy.has(domain)) continue;
      busy.add(domain);
      track(deliverTo(domain).finally(() => { busy.delete(domain); if (!closing && db.get('SELECT 1 FROM deliveries d LEFT JOIN servers s ON s.domain = d.domain WHERE coalesce(s.next, 0) <= ?', Date.now())) pump(); }));
    }
  }
  async function deliverTo(domain) {
    db.run('INSERT OR IGNORE INTO servers (domain) VALUES (?)', domain);
    for (let d; !closing && (d = db.get('SELECT * FROM deliveries WHERE domain = ? ORDER BY id LIMIT 1', domain));) {
      let status = 0;
      try {
        const response = await open(d.inbox, { method: 'POST', body: d.body, insecure, timeoutMs: 15_000, headers: (url) => signedHeaders({ method: 'POST', url, body: d.body, keyId: d.key_id, privateKey: d.private_key, headers: { 'content-type': 'application/activity+json', 'content-length': Buffer.byteLength(d.body), 'user-agent': `BriansStreamingMusic (+${base})` } }) });
        status = response.statusCode;
        response.destroy();
      } catch { /* unreachable: try again later */ }
      if (closing) return;
      const retry = status === 0 || status === 408 || status === 429 || status >= 500;
      if (!retry || d.tries >= 12) { db.run('DELETE FROM deliveries WHERE id = ?', d.id); db.run('UPDATE servers SET fails = 0, next = 0 WHERE domain = ?', domain); continue; }
      const { fails } = db.get('SELECT fails FROM servers WHERE domain = ?', domain);
      db.run('UPDATE deliveries SET tries = tries + 1 WHERE id = ?', d.id);
      db.run('UPDATE servers SET fails = fails + 1, next = ? WHERE domain = ?', Date.now() + (config.retryMs ?? RETRY[Math.min(fails, RETRY.length - 1)]), domain);
      return;
    }
  }

  // ---- Telling other servers what happened here ----
  const local = (id) => db.get('SELECT * FROM users WHERE id = ? AND domain IS NULL', id);
  const stampId = (kind, ...parts) => `${base}/ap/${kind}/${parts.join('-')}`;
  const tell = {
    // Call after anything that may change a track. Works out whether it appeared, changed or went away.
    trackChanged(id) {
      const t = db.get(`${TRACK} WHERE t.id = ?`, id);
      if (!t || t.uri) return;
      const shown = !!db.get(`SELECT 1 FROM tracks t JOIN users u ON u.id = t.user_id WHERE t.id = ? AND ${visible}`, id);
      if (!shown && !t.federated) return;
      const inboxes = [...followerInboxes(t.user_id), ...listenerInboxes(id)];
      db.run('UPDATE tracks SET federated = ? WHERE id = ?', shown ? 1 : 0, id);
      const audience = { to: [PUBLIC], cc: [`${base}/ap/users/${t.handle}/followers`] };
      if (!shown) send(local(t.user_id), inboxes, { type: 'Delete', ...audience, object: { id: trackUri(t), type: 'Tombstone' } });
      else if (t.federated) send(local(t.user_id), inboxes, { type: 'Update', ...audience, object: trackObject(t) });
      else send(local(t.user_id), inboxes, createActivity(t));
    },
    trackDeleted(t) {
      if (t.federated) send(local(t.user_id), [...followerInboxes(t.user_id), ...listenerInboxes(t.id)], { type: 'Delete', to: [PUBLIC], object: { id: trackUri(t), type: 'Tombstone' } });
    },
    userChanged(u) { send(u, followerInboxes(u.id), { type: 'Update', to: [PUBLIC], object: actorJson(u) }); },
    userDeleted(u) {
      const known = db.all('SELECT DISTINCT coalesce(shared_inbox, inbox) AS inbox FROM users WHERE domain IS NOT NULL').map((r) => r.inbox);
      if (u.private_key) send(u, known, { type: 'Delete', to: [PUBLIC], object: actorUri(u) });
    },
    follow(u, target, created, on) {
      if (!target.domain) return;
      const follow = { id: stampId('follows', u.id, target.id, created), type: 'Follow', actor: actorUri(u), object: target.actor_uri };
      send(u, [target.inbox], on ? follow : { type: 'Undo', object: follow });
    },
    like(u, t, created, on) {
      if (!t.uri) return;
      const like = { id: stampId('likes', u.id, t.id, created), type: 'Like', actor: actorUri(u), object: t.uri };
      send(u, [t.inbox], on ? like : { type: 'Undo', object: like });
    },
    repost(u, t, created, on) {
      const share = { id: stampId('reposts', u.id, t.id, created), type: 'Announce', actor: actorUri(u), object: trackUri(t), published: new Date(created).toISOString(), to: [PUBLIC], cc: [`${actorUri(u)}/followers`, ...(t.uri ? [t.actor_uri] : [])] };
      send(u, [...followerInboxes(u.id), t.uri && t.inbox], on ? share : { type: 'Undo', to: [PUBLIC], object: share });
    },
    comment(u, c, t) {
      if (t.visibility !== 'public') return;
      const note = noteObject(c, u, t);
      send(u, [t.uri && t.inbox], { id: `${note.id}/create`, type: 'Create', to: note.to, cc: note.cc, object: note });
    },
    commentDeleted(c, t) {
      const author = local(c.user_id);
      if (author && t.uri) send(author, [t.inbox], { type: 'Delete', to: [PUBLIC], object: { id: commentUri(c), type: 'Tombstone' } });
    },
  };

  // ---- Receiving ----
  async function signer(signature) {
    const keyHost = hostOf(signature.keyId);
    if (!keyHost || keyHost === host) throw new RemoteError('Unknown key');
    if (isBlocked(keyHost)) throw new RemoteError('That server is blocked here');
    const known = db.get('SELECT * FROM users WHERE key_id = ?', signature.keyId);
    if (known && signature.matches(known.public_key)) return known;
    // Unknown, or the key was replaced: ask its server, but not so often that strangers can make us flood it.
    if (known && Date.now() - known.refreshed < MINUTE) throw new RemoteError('The signature does not match');
    const document = await fetchObject(signature.keyId.split('#')[0]);
    const owner = document.publicKey ? document : await fetchObject(String(document.owner || ''));
    const actor = saveActor(owner);
    if (actor.key_id !== signature.keyId || !signature.matches(actor.public_key)) throw new RemoteError('The signature does not match');
    return actor;
  }
  const followed = (u) => !!db.get('SELECT 1 FROM follows f JOIN users x ON x.id = f.user_id WHERE f.target_id = ? AND x.domain IS NULL', u.id);

  const receive = {
    Follow(activity, from) {
      const target = userByUri(idOf(activity.object));
      if (!target || target.domain) return;
      if (db.run('INSERT OR IGNORE INTO follows (user_id, target_id, created) VALUES (?,?,?)', from.id, target.id, Date.now()).changes) notify(target.id, from, 'follow');
      send(target, [from.inbox], { type: 'Accept', object: { id: idOf(activity), type: 'Follow', actor: from.actor_uri, object: actorUri(target) } });
    },
    Accept(activity, from) { answerFollow(activity, from, 'UPDATE follows SET pending = 0 WHERE user_id = ? AND target_id = ?'); },
    Reject(activity, from) { answerFollow(activity, from, 'DELETE FROM follows WHERE user_id = ? AND target_id = ?'); },
    Like(activity, from) {
      const t = trackByUri(idOf(activity.object));
      if (t && !t.uri && db.run('INSERT OR IGNORE INTO likes VALUES (?,?,?)', from.id, t.id, Date.now()).changes) notify(t.user_id, from, 'like', t.id);
    },
    async Announce(activity, from) {
      if (!isPublic(activity)) return;
      const uri = idOf(activity.object);
      let t = trackByUri(uri);
      if (!t || t.uri) {
        if (!followed(from) || hostOf(uri) === host) return;
        t ||= await fetchTrack(uri);
        if (!trackByUri(uri)) return; // by someone suspended here
      }
      if (db.run('INSERT OR IGNORE INTO reposts VALUES (?,?,?)', from.id, t.id, past(activity.published)).changes && !t.uri) notify(t.user_id, from, 'repost', t.id);
    },
    async Create(activity, from) {
      const object = activity.object;
      if (object?.type === 'Audio') { if (followed(from)) saveTrack(object, from); return; }
      if (object?.type !== 'Note') return;
      const { t, parent } = answered(idOf(object.inReplyTo));
      if (t && limits.hit(`remote-comment:${from.id}`, 60, 15 * MINUTE)) saveComment(object, from, t, parent);
    },
    Update(activity, from) {
      const object = activity.object;
      if (!object || typeof object !== 'object') return;
      if (ACTORS.includes(object.type)) { if (object.id === from.actor_uri) saveActor(object); return; }
      if (object.type === 'Audio') { if (db.get('SELECT 1 FROM tracks WHERE uri = ? AND user_id = ?', idOf(object), from.id)) saveTrack(object, from); return; }
      const old = object.type === 'Note' && db.get('SELECT * FROM comments WHERE uri = ? AND user_id = ?', idOf(object), from.id);
      if (old) saveComment(object, from, db.get(`${TRACK} WHERE t.id = ?`, old.track_id));
    },
    Delete(activity, from) {
      const uri = idOf(activity.object);
      if (uri === from.actor_uri) { removeUser(from.id); return; }
      const t = db.get('SELECT * FROM tracks WHERE uri = ? AND user_id = ?', uri, from.id);
      if (t) removeTrack(t);
      db.run('DELETE FROM comments WHERE uri = ? AND user_id = ?', uri, from.id);
    },
    Undo(activity, from) {
      const undone = activity.object;
      const uri = idOf(undone?.object);
      if (undone?.type === 'Follow') { const target = userByUri(uri); if (target && !target.domain) db.run('DELETE FROM follows WHERE user_id = ? AND target_id = ?', from.id, target.id); return; }
      const table = { Like: 'likes', Announce: 'reposts' }[undone?.type];
      const t = table && trackByUri(uri);
      if (t) db.run(`DELETE FROM ${table} WHERE user_id = ? AND track_id = ?`, from.id, t.id);
    },
  };
  function answerFollow(activity, from, sql) {
    const match = /^(.*\/ap\/follows\/)(\d+)-(\d+)-\d+$/.exec(idOf(activity.object));
    if (match && match[1] === `${base}/ap/follows/` && Number(match[3]) === from.id) db.run(sql, Number(match[2]), from.id);
  }

  const lines = new Map(); // each server's messages are handled in the order they came
  async function inbox(ctx) {
    if (!limits.hit(`inbox:${ctx.ip}`, 6000, 60 * MINUTE)) fail(429, 'Too many messages. Try again later.');
    const body = await readBody(ctx.req, 1024 * 1024);
    let activity, from;
    try {
      activity = JSON.parse(body);
      const signature = parseSignature(ctx.req, body, host);
      const about = idOf(activity?.object);
      // Large servers announce every deleted account to everyone. If we never knew it, there is nothing to do or check.
      if (activity?.type === 'Delete' && about === idOf(activity.actor) && !db.get('SELECT 1 FROM users WHERE actor_uri = ?', about)) { ctx.send(202, 'text/plain', ''); return; }
      from = await signer(signature);
    } catch (error) {
      if (error.status === 429) throw error;
      fail(401, error instanceof RemoteError ? error.message : 'The message could not be read.');
    }
    if (idOf(activity.actor) !== from.actor_uri) fail(403, 'The message was signed by someone else.');
    if (!from.suspended && typeof activity.type === 'string' && Object.hasOwn(receive, activity.type)) {
      const waiting = lines.get(from.domain) || { last: Promise.resolve(), size: 0 };
      if (waiting.size >= 1000) fail(503, 'Busy. Try again later.');
      waiting.size++;
      lines.set(from.domain, waiting);
      waiting.last = track(waiting.last.then(async () => {
        const current = db.get('SELECT * FROM users WHERE id = ? AND suspended = 0', from.id);
        if (current) await receive[activity.type](activity, current);
      }).finally(() => { if (!--waiting.size) lines.delete(from.domain); }));
    }
    ctx.send(202, 'text/plain', '');
  }

  // ---- Addresses other servers use ----
  if (enabled) {
    const json = (ctx, data, type = AP_TYPE) => { ctx.res.setHeader('Vary', 'Accept'); ctx.send(200, type, JSON.stringify(data)); };
    const person = (ctx) => db.get('SELECT * FROM users WHERE handle = ? AND domain IS NULL AND suspended = 0', ctx.params.handle.toLowerCase()) || fail(404, 'There is no one here by that name.');
    const collection = (id, totalItems, extra) => ({ '@context': CONTEXT, id, type: 'OrderedCollection', totalItems, ...extra });
    on('GET', '/.well-known/webfinger', (ctx) => {
      const resource = ctx.query.get('resource') || '';
      const name = /^acct:@?([^@]+)@(.+)$/.exec(resource);
      const handle = name ? (name[2].toLowerCase() === host ? name[1].toLowerCase() : '') : resource.startsWith(`${base}/`) ? resource.slice(base.length + 1).replace(/^ap\/users\//, '').toLowerCase() : '';
      const isServer = handle === 'server.actor' || handle === 'ap/server';
      const u = isServer ? null : handle && db.get('SELECT * FROM users WHERE handle = ? AND domain IS NULL AND suspended = 0', handle);
      if (!u && !isServer) fail(404, 'There is no one here by that name.');
      ctx.res.setHeader('Access-Control-Allow-Origin', '*');
      json(ctx, { subject: `acct:${isServer ? 'server.actor' : u.handle}@${host}`, links: [{ rel: 'self', type: 'application/activity+json', href: isServer ? serverActor().uri : actorUri(u) }, ...(u ? [{ rel: 'http://webfinger.net/rel/profile-page', type: 'text/html', href: `${base}/${u.handle}` }] : [])] }, 'application/jrd+json; charset=utf-8');
    });
    on('GET', '/.well-known/nodeinfo', (ctx) => json(ctx, { links: [{ rel: 'http://nodeinfo.diaspora.software/ns/schema/2.1', href: `${base}/ap/nodeinfo/2.1` }] }, 'application/json; charset=utf-8'));
    on('GET', '/ap/nodeinfo/2.1', (ctx) => json(ctx, {
      version: '2.1', software: { name: 'briansstreamingmusic', version: '0.2.0', repository: 'https://github.com/bcroner/BriansStreamingMusic' }, protocols: ['activitypub'], services: { inbound: [], outbound: ['rss2.0'] }, openRegistrations: config.registration,
      usage: { users: { total: db.get('SELECT count(*) AS n FROM users WHERE domain IS NULL').n }, localPosts: db.get(`SELECT count(*) AS n FROM tracks t JOIN users u ON u.id = t.user_id WHERE t.uri IS NULL AND ${visible}`).n }, metadata: { nodeName: config.siteName },
    }, 'application/json; charset=utf-8'));
    on('GET', '/ap/server', (ctx) => {
      const { uri, publicKey } = serverActor();
      json(ctx, { '@context': CONTEXT, id: uri, type: 'Application', preferredUsername: 'server.actor', name: config.siteName, url: base, inbox: `${base}/ap/inbox`, outbox: `${uri}/outbox`, endpoints: { sharedInbox: `${base}/ap/inbox` }, manuallyApprovesFollowers: true, publicKey: { id: `${uri}#main-key`, owner: uri, publicKeyPem: publicKey } });
    });
    on('GET', '/ap/server/outbox', (ctx) => json(ctx, collection(`${base}/ap/server/outbox`, 0, { orderedItems: [] })));
    on('GET', '/ap/users/:handle', (ctx) => json(ctx, actorJson(person(ctx))));
    on('GET', '/ap/users/:handle/outbox', (ctx) => {
      const u = person(ctx);
      const id = `${actorUri(u)}/outbox`;
      const total = db.get(`SELECT count(*) AS n FROM tracks t JOIN users u ON u.id = t.user_id WHERE t.user_id = ? AND ${visible}`, u.id).n;
      const page = Math.min(100_000, Math.floor(Number(ctx.query.get('page')) || 0));
      if (page < 1) return json(ctx, collection(id, total, { first: `${id}?page=1` }));
      const rows = db.all(`${TRACK} WHERE t.user_id = ? AND ${visible} ORDER BY t.published DESC, t.id LIMIT ? OFFSET ?`, u.id, PAGE, (page - 1) * PAGE);
      return json(ctx, { '@context': CONTEXT, id: `${id}?page=${page}`, type: 'OrderedCollectionPage', partOf: id, ...(page * PAGE < total && { next: `${id}?page=${page + 1}` }), orderedItems: rows.map(createActivity) });
    });
    // Only how many, not who: other servers don't need a list of someone's followers.
    for (const [name, column] of [['followers', 'target_id'], ['following', 'user_id']]) {
      on('GET', `/ap/users/:handle/${name}`, (ctx) => { const u = person(ctx); json(ctx, collection(`${actorUri(u)}/${name}`, db.get(`SELECT count(*) AS n FROM follows WHERE ${column} = ?`, u.id).n)); });
    }
    const ourTrack = (ctx) => db.get(`${TRACK} WHERE t.id = ? AND t.uri IS NULL AND ${visible}`, ctx.params.id) || fail(404, 'This track does not exist, or it is private.');
    on('GET', '/ap/tracks/:id', (ctx) => json(ctx, { '@context': CONTEXT, ...trackObject(ourTrack(ctx)) }));
    on('GET', '/ap/tracks/:id/create', (ctx) => json(ctx, { '@context': CONTEXT, ...createActivity(ourTrack(ctx)) }));
    on('GET', '/ap/tracks/:id/comments', (ctx) => {
      const t = ourTrack(ctx);
      const rows = db.all('SELECT c.*, u.handle, u.actor_uri FROM comments c JOIN users u ON u.id = c.user_id WHERE c.track_id = ? AND u.suspended = 0 ORDER BY c.id DESC LIMIT ?', t.id, SHOWN_COMMENTS);
      const total = db.get('SELECT count(*) AS n FROM comments c JOIN users u ON u.id = c.user_id WHERE c.track_id = ? AND u.suspended = 0', t.id).n;
      json(ctx, collection(`${trackUri(t)}/comments`, total, { orderedItems: rows.map((c) => (c.uri ? c.uri : noteObject(c, c, t))) }));
    });
    on('GET', '/ap/comments/:id', (ctx) => {
      const c = commentByUri(`${base}/ap/comments/${ctx.params.id}`);
      const author = c && db.get('SELECT * FROM users WHERE id = ? AND suspended = 0', c.user_id);
      const t = author && db.get(`${TRACK} WHERE t.id = ? AND ${visible}`, c.track_id);
      if (!t) fail(404, 'This comment does not exist.');
      json(ctx, { '@context': CONTEXT, ...noteObject(c, author, t) });
    });
    on('POST', '/ap/inbox', inbox);
    on('POST', '/ap/users/:handle/inbox', (ctx) => { person(ctx); return inbox(ctx); });

    on('POST', '/api/resolve', async (ctx) => {
      need(ctx);
      throttle(ctx, 'resolve', 60, 60 * MINUTE);
      const text = JSON.parse(await readBody(ctx.req, 10_000)).text;
      if (typeof text !== 'string' || text.length > 1000) fail(400, 'Type an address such as @name@server.');
      try { return { url: await resolve(text) }; } catch (error) {
        if (!(error instanceof RemoteError) && !error.code) throw error;
        return fail(error.status === 404 ? 404 : 502, { 404: 'Nobody was found at that address.' }[error.status] || (error instanceof RemoteError ? `${error.message}.` : 'That server could not be reached.'));
      }
    });
    on('GET', '/api/admin/servers', (ctx) => {
      needAdmin(ctx);
      return { servers: db.all(`SELECT s.domain, s.blocked, s.fails, (SELECT count(*) FROM users WHERE domain = s.domain) AS people, (SELECT count(*) FROM tracks t JOIN users u ON u.id = t.user_id WHERE u.domain = s.domain) AS tracks,
        (SELECT count(*) FROM deliveries WHERE domain = s.domain) AS waiting FROM servers s ORDER BY s.blocked DESC, people DESC, s.domain LIMIT 500`).map((s) => ({ ...s, blocked: !!s.blocked })) };
    });
    on('PUT', '/api/admin/servers/:domain/block', (ctx) => {
      needAdmin(ctx);
      const domain = ctx.params.domain.trim().toLowerCase();
      if (!/^[a-z0-9.-]+(:\d+)?$/.test(domain) || domain === host) fail(400, 'Type a server name, such as spam.example.');
      db.run('INSERT INTO servers (domain, blocked) VALUES (?, 1) ON CONFLICT (domain) DO UPDATE SET blocked = 1', domain);
      for (const u of db.all('SELECT * FROM users WHERE domain IS NOT NULL')) if (isBlocked(u.domain)) removeUser(u.id);
      for (const { domain: d } of db.all('SELECT DISTINCT domain FROM deliveries')) if (isBlocked(d)) db.run('DELETE FROM deliveries WHERE domain = ?', d);
      return {};
    });
    on('DELETE', '/api/admin/servers/:domain/block', (ctx) => { needAdmin(ctx); db.run('UPDATE servers SET blocked = 0 WHERE domain = ?', ctx.params.domain); return {}; });

    db.run(`UPDATE tracks SET federated = 1 WHERE uri IS NULL AND id IN (SELECT t.id FROM tracks t JOIN users u ON u.id = t.user_id WHERE ${visible})`);
  }
  const timer = setInterval(pump, 30_000);
  timer.unref();
  pump();

  // ---- Playing a track that lives elsewhere ----
  // Audio passes through this server, so the other one never learns who is listening.
  async function relay(ctx, t) {
    if (!enabled) fail(404, 'This track is on another server, and connections to other servers are turned off.');
    const { req, res } = ctx;
    const stop = new AbortController();
    res.on('close', () => stop.abort());
    let upstream;
    try {
      upstream = await open(t.stream_url, { insecure, signal: stop.signal, timeoutMs: 30_000, headers: { 'accept-encoding': 'identity', ...(req.headers.range && { range: req.headers.range }) } });
    } catch { return fail(502, "The artist's server could not be reached."); }
    if (![200, 206, 416].includes(upstream.statusCode)) { upstream.destroy(); return fail(502, "The artist's server did not send the audio."); }
    upstream.socket?.setTimeout(600_000); // browsers pause reading once they have enough buffered
    const headers = { 'Content-Type': t.stream_type, 'Cache-Control': 'private, max-age=3600' };
    for (const name of ['content-length', 'content-range', 'accept-ranges']) if (upstream.headers[name]) headers[name] = upstream.headers[name];
    res.writeHead(upstream.statusCode, headers);
    if (req.method === 'HEAD') { upstream.destroy(); return res.end(); }
    upstream.on('error', () => res.destroy());
    upstream.pipe(res);
  }

  const off = Object.fromEntries(Object.keys(tell).map((name) => [name, () => {}]));
  return {
    enabled, host, relay, freshTrack, freshUser, actorUri, trackUri, tell: enabled ? tell : off,
    busy: () => background.size > 0, settle: () => Promise.all(background), pump,
    async close() { closing = true; clearInterval(timer); await Promise.race([Promise.all(background), new Promise((r) => setTimeout(r, 3000).unref())]); },
  };
}
