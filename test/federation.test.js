import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { configFromEnv } from '../src/config.js';
import { checkUrl, isPublicAddress, open, signedHeaders } from '../src/remote.js';
import { htmlToText } from '../src/text.js';

const dir = mkdtempSync(path.join(tmpdir(), 'bsm-fed-'));
const mp3 = path.join(dir, 'song.mp3');
const png = path.join(dir, 'pic.png');
const sites = {};
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

async function start(name, port) {
  const url = `http://127.0.0.1:${port}`;
  const app = await createApp({ ...configFromEnv({ DATA_DIR: path.join(dir, name), TRUST_PROXY: '1' }), publicUrl: url, federation: true, insecureFederation: true, refreshMs: 0, retryMs: 100 });
  await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
  return { app, url, port, host: `127.0.0.1:${port}` };
}
// Waits until every server has finished sending and receiving.
async function settle() {
  for (let quiet = 0; quiet < 3;) {
    const all = Object.values(sites).filter((s) => s.app);
    await Promise.all(all.map((s) => s.app.idle()));
    await new Promise((r) => setTimeout(r, 15));
    quiet = all.some((s) => s.app.federation.busy()) ? 0 : quiet + 1;
  }
}
let people = 0;
async function join(site, handle) {
  let cookie = '';
  const address = `10.1.0.${++people}`;
  const call = async (method, url, body, headers = {}) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(site.url + url, { method, redirect: 'manual', headers: { 'X-Requested-With': 'bsm', 'X-Forwarded-For': address, Cookie: cookie, ...(body && !raw && { 'Content-Type': 'application/json' }), ...headers }, body: body && (raw ? body : JSON.stringify(body)) });
    if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    const bytes = Buffer.from(await res.arrayBuffer());
    let data = null;
    try { data = JSON.parse(bytes); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, bytes, data };
  };
  call.ok = async (...args) => { const r = await call(...args); assert.ok(r.status < 300, `${args[0]} ${args[1]}: ${r.status} ${r.bytes.subarray(0, 300)}`); return r.data; };
  await call.ok('POST', '/api/join', { handle, name: `The ${handle}`, password: 'correct horse' });
  call.address = `@${handle}@${site.host}`;
  call.remote = `${handle}@${site.host}`;
  return call;
}
async function publish(c, site, title, extra = {}) {
  const { track } = await c.ok('POST', '/api/tracks', readFileSync(mp3), { 'X-File-Name': 'song.mp3' });
  await site.app.idle();
  const done = (await c.ok('PATCH', `/api/tracks/${track.id}`, { title, visibility: 'public', ...extra })).track;
  await settle();
  return done;
}
const follow = async (c, who) => { const { url } = await c.ok('POST', '/api/resolve', { text: who.address }); assert.equal(url, `/${who.remote}`); await c.ok('PUT', `/api/users/${who.remote}/follow`); await settle(); };

before(async () => {
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=440:d=4', mp3]);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=300x200', '-frames:v', '1', png]);
  for (const name of ['a', 'b', 'c']) sites[name] = await start(name, await freePort());
});
after(async () => { for (const s of Object.values(sites)) await s.app.close(); rmSync(dir, { recursive: true, force: true }); });

test('following, hearing, liking, reposting and commenting between servers', async () => {
  const ann = await join(sites.a, 'ann');
  const bob = await join(sites.b, 'bob');
  const cat = await join(sites.c, 'cat');
  const early = await publish(ann, sites.a, 'Before Anyone', { tags: ['Night Drive'], description: 'Line one\nline <two>' });
  await ann.ok('PUT', `/api/tracks/${early.id}/art`, readFileSync(png));
  await settle();

  await follow(bob, ann);
  const profile = (await bob.ok('GET', `/api/users/${ann.remote}`)).user;
  assert.equal(profile.name, 'The ann');
  assert.equal(profile.following, true);
  assert.equal(profile.pending, false, 'the other server accepted');
  assert.equal(profile.original.url, `${sites.a.url}/ann`);
  assert.equal((await ann.ok('GET', '/api/activity')).activity[0].user.handle, bob.remote);
  await settle();
  const [old] = (await bob.ok('GET', '/api/feed')).tracks;
  assert.equal(old.title, 'Before Anyone', 'earlier tracks are brought over');
  assert.equal(old.description, 'Line one\nline <two>');
  assert.deepEqual(old.tags, ['night-drive']);
  assert.equal(old.wave, early.wave, 'the waveform travels with the track');
  assert.equal(old.duration, early.duration);
  assert.equal((await bob('GET', old.art)).bytes.readUInt16BE(0), 0xffd8, 'artwork is served from here');

  const hit = await publish(ann, sites.a, 'Fresh');
  const [fresh] = (await bob.ok('GET', '/api/feed')).tracks;
  assert.equal(fresh.title, 'Fresh', 'new tracks arrive by themselves');
  assert.equal((await cat.ok('GET', '/api/tracks')).tracks.length, 0);
  assert.equal((await bob.ok('GET', '/api/tracks')).tracks.length, 0, 'New lists this server only');

  const direct = await ann('GET', hit.stream);
  assert.deepEqual((await bob('GET', fresh.stream)).bytes, direct.bytes, 'audio is relayed');
  const part = await bob('GET', fresh.stream, undefined, { Range: 'bytes=100-199' });
  assert.equal(part.status, 206);
  assert.deepEqual(part.bytes, direct.bytes.subarray(100, 200));

  await bob.ok('PUT', `/api/tracks/${fresh.id}/like`);
  await bob.ok('POST', `/api/tracks/${fresh.id}/comments`, { body: 'this & <that>', at: 1500 });
  await follow(cat, bob);
  await bob.ok('PUT', `/api/tracks/${fresh.id}/repost`);
  await settle();
  const home = (await ann.ok('GET', `/api/tracks/${hit.id}`)).track;
  assert.deepEqual([home.likes, home.reposts, home.comments], [1, 1, 1]);
  const [comment] = (await ann.ok('GET', `/api/tracks/${hit.id}/comments`)).comments;
  assert.deepEqual([comment.body, comment.at, comment.user.handle], ['this & <that>', 1500, bob.remote]);

  const [seen] = (await cat.ok('GET', '/api/feed')).tracks;
  assert.equal(seen.title, 'Fresh', 'a repost carries the track to a third server');
  assert.equal(seen.user.handle, ann.remote);
  assert.equal(seen.repostedBy.handle, bob.remote);
  const catTrack = `/api/users/${ann.remote}/tracks/${seen.slug}`;
  const looked = (await cat.ok('GET', catTrack)).track;
  await settle();
  assert.equal(looked.likes, 1, 'counts come from the artist');
  assert.equal((await cat.ok('GET', `/api/tracks/${seen.id}/comments`)).comments[0].body, 'this & <that>', 'comments from a third server appear');

  await ann.ok('DELETE', `/api/comments/${comment.id}`);
  for (const [c, id] of [[bob, fresh.id], [cat, seen.id]]) {
    await c.ok('GET', `/api/users/${ann.remote}/tracks/fresh`);
    await settle();
    assert.equal((await c.ok('GET', `/api/tracks/${id}/comments`)).comments.length, 0, 'the artist removing a comment removes it everywhere');
  }

  await bob.ok('DELETE', `/api/tracks/${fresh.id}/like`);
  await bob.ok('DELETE', `/api/tracks/${fresh.id}/repost`);
  await settle();
  const after = (await ann.ok('GET', `/api/tracks/${hit.id}`)).track;
  assert.deepEqual([after.likes, after.reposts], [0, 0]);

  await ann.ok('PATCH', `/api/tracks/${hit.id}`, { title: 'Fresher' });
  await settle();
  assert.equal((await bob.ok('GET', `/api/tracks/${fresh.id}`)).track.title, 'Fresher');
  await ann.ok('PATCH', `/api/tracks/${hit.id}`, { visibility: 'private' });
  await settle();
  assert.equal((await bob('GET', `/api/tracks/${fresh.id}`)).status, 404, 'made private there, gone here');
  assert.equal((await bob('GET', `/api/users/${ann.remote}/tracks/before-anyone`)).status, 200);

  await bob.ok('DELETE', `/api/users/${ann.remote}/follow`);
  await settle();
  assert.equal((await ann.ok('GET', '/api/users/ann')).user.counts.followers, 0);

  await ann.ok('POST', '/api/me/delete', { password: 'correct horse' });
  await settle();
  assert.equal((await bob('GET', `/api/users/${ann.remote}`)).status, 404, 'a deleted account goes everywhere');
  await assert.rejects(join(sites.a, 'ann'), /taken/, 'and nobody can take the name');
});

test('private tracks never leave', async () => {
  const dee = await join(sites.a, 'dee');
  const eve = await join(sites.b, 'eve');
  await follow(eve, dee);
  const { track } = await dee.ok('POST', '/api/tracks', readFileSync(mp3), { 'X-File-Name': 'secret.mp3' });
  await settle();
  await dee.ok('PATCH', `/api/tracks/${track.id}`, { title: 'Still secret' });
  await dee.ok('POST', `/api/tracks/${track.id}/comments`, { body: 'note to self' });
  await settle();
  assert.equal((await eve.ok('GET', '/api/feed')).tracks.length, 0);
  assert.equal((await eve('GET', `/api/users/${dee.remote}/tracks/still-secret`)).status, 404);
  for (const url of [`/ap/tracks/${track.id}`, `/ap/tracks/${track.id}/comments`]) assert.equal((await fetch(sites.a.url + url)).status, 404);
  assert.ok(!(await (await fetch(`${sites.a.url}/ap/users/dee/outbox?page=1`)).text()).includes('ecret'));
});

test('messages wait for a server that is down', async () => {
  const fay = await join(sites.a, 'fay');
  const gus = await join(sites.b, 'gus');
  await follow(gus, fay);
  const { port } = sites.b;
  await sites.b.app.close();
  delete sites.b;
  const t = await publish(fay, sites.a, 'While You Were Out');
  await fay.ok('PATCH', `/api/tracks/${t.id}`, { title: 'While You Were Away' });
  assert.ok(sites.a.app.db.get('SELECT count(*) AS n FROM deliveries').n >= 2);
  sites.b = await start('b', port);
  await new Promise((r) => setTimeout(r, 200));
  sites.a.app.federation.pump();
  await settle();
  assert.equal(sites.a.app.db.get('SELECT count(*) AS n FROM deliveries').n, 0);
  assert.deepEqual(sites.b.app.db.all('SELECT title FROM tracks WHERE user_id = (SELECT id FROM users WHERE handle = ?)', fay.remote).map((r) => r.title), ['While You Were Away']);
});

// A server under an attacker's control. It answers with whatever `pages` holds.
async function hostile() {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const pages = {};
  const server = http.createServer((req, res) => {
    const page = pages[req.url];
    if (!page) return res.writeHead(404).end();
    return res.writeHead(200, { 'Content-Type': page.type || 'application/activity+json' }).end(JSON.stringify(page.body));
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const actor = (name) => ({ id: `${url}/${name}`, type: 'Person', preferredUsername: name, inbox: `${url}/${name}/inbox`, publicKey: { id: `${url}/${name}#main-key`, owner: `${url}/${name}`, publicKeyPem: keys.publicKey } });
  const post = async (site, activity, { name = 'mal', change = (h) => h, body = JSON.stringify(activity), to = site.url } = {}) => {
    const headers = change(signedHeaders({ method: 'POST', url: new URL(`${to}/ap/inbox`), body, keyId: `${url}/${name}#main-key`, privateKey: keys.privateKey, headers: { 'content-type': 'application/activity+json' } }));
    delete headers.host;
    const res = await fetch(`${site.url}/ap/inbox`, { method: 'POST', headers, body });
    await settle();
    return res.status;
  };
  pages['/mal'] = { body: actor('mal') };
  return { url, host: `127.0.0.1:${port}`, pages, actor, post, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

test('forged and tampered messages do nothing', async () => {
  const evil = await hostile();
  try {
    const hal = await join(sites.a, 'hal');
    const ivy = await join(sites.b, 'ivy');
    await follow(ivy, hal);
    const t = await publish(hal, sites.a, 'Target');
    const uri = `${sites.a.url}/ap/tracks/${t.id}`;
    const me = `${evil.url}/mal`;
    const everyone = ['https://www.w3.org/ns/activitystreams#Public'];
    const like = { id: `${me}/1`, type: 'Like', actor: me, object: uri };
    const likes = () => sites.a.app.db.get('SELECT count(*) AS n FROM likes WHERE track_id = ?', t.id).n;
    const post = (activity, options) => evil.post(sites.a, activity, options);

    assert.equal(await post(like, { change: (h) => ({ ...h, signature: undefined }) }), 401, 'unsigned');
    assert.equal(await post(like, { change: (h) => ({ ...h, date: new Date(Date.now() - 1e8).toUTCString() }) }), 401, 'old');
    assert.equal(await post(like, { change: (h) => ({ ...h, digest: `SHA-256=${Buffer.alloc(32).toString('base64')}` }) }), 401, 'body changed');
    assert.equal(await post(like, { change: (h) => ({ ...h, signature: h.signature.replace(' digest', '') }) }), 401, 'body not covered');
    assert.equal(await post(like, { to: sites.c.url }), 401, 'meant for another server');
    assert.equal(likes(), 0);
    assert.equal(await post({ ...like, actor: `${sites.b.url}/ap/users/ivy` }), 403, 'signed by someone else');
    assert.equal(await post(like), 202);
    assert.equal(likes(), 1, 'a proper one does work');

    // Speaking for others inside a properly signed message.
    const ivyUri = `${sites.b.url}/ap/users/ivy`;
    const halUri = `${sites.a.url}/ap/users/hal`;
    await post({ id: `${me}/2`, type: 'Undo', actor: me, object: { type: 'Follow', actor: ivyUri, object: halUri } });
    assert.equal((await hal.ok('GET', '/api/users/hal')).user.counts.followers, 1, "someone else's follow stays");
    const note = { id: `${me}/n1`, type: 'Note', attributedTo: me, inReplyTo: uri, to: everyone, content: '<p>@hal@x 0:02 <b>nice</b> &amp; <img src=x onerror=alert(1)>loud</p>' };
    await post({ id: `${me}/3`, type: 'Create', actor: me, object: { ...note, attributedTo: ivyUri } });
    await post({ id: `${me}/4`, type: 'Create', actor: me, object: { ...note, id: `${sites.b.url}/ap/comments/9-9` } });
    await post({ id: `${me}/5`, type: 'Create', actor: me, object: { ...note, to: [halUri] } });
    assert.equal((await hal.ok('GET', `/api/tracks/${t.id}/comments`)).comments.length, 0, 'forged and direct messages are not shown');
    await post({ id: `${me}/6`, type: 'Create', actor: me, object: note });
    const [c] = (await hal.ok('GET', `/api/tracks/${t.id}/comments`)).comments;
    assert.deepEqual([c.body, c.at], ['nice & loud', 2000], 'only the words are kept, and a written time is used');
    await post({ id: `${me}/7`, type: 'Delete', actor: me, object: uri });
    await post({ id: `${me}/8`, type: 'Update', actor: me, object: { id: uri, type: 'Audio', name: 'Hacked', attributedTo: halUri, to: everyone } });
    assert.equal((await hal.ok('GET', `/api/tracks/${t.id}`)).track.title, 'Target');

    // On ivy's server: a stranger cannot push tracks, change hal's, or answer a follow meant for hal.
    const song = { id: `${me}/song`, type: 'Audio', name: 'Spam', attributedTo: me, to: everyone, url: [{ type: 'Link', mediaType: 'audio/mpeg', href: `${evil.url}/x.mp3` }] };
    await evil.post(sites.b, { id: `${me}/9`, type: 'Create', actor: me, object: song });
    await evil.post(sites.b, { id: `${me}/10`, type: 'Update', actor: me, object: { ...song, id: uri, attributedTo: halUri } });
    await evil.post(sites.b, { id: `${me}/11`, type: 'Delete', actor: me, object: uri });
    const f = sites.b.app.db.get("SELECT f.* FROM follows f JOIN users u ON u.id = f.user_id WHERE u.handle = 'ivy'");
    await evil.post(sites.b, { id: `${me}/12`, type: 'Reject', actor: me, object: `${sites.b.url}/ap/follows/${f.user_id}-${f.target_id}-${f.created}` });
    assert.deepEqual((await ivy.ok('GET', '/api/feed')).tracks.map((x) => x.title), ['Target']);

    // Fetched pages: a wrong author, a wrong server, and an uploaded file posing as a server's answer.
    evil.pages['/stolen'] = { body: { ...song, id: `${evil.url}/stolen`, attributedTo: halUri } };
    evil.pages['/posing'] = { body: { ...evil.actor('posing'), id: halUri } };
    evil.pages['/file'] = { type: 'application/json', body: evil.actor('file') };
    evil.pages['/badkey'] = { body: { ...evil.actor('badkey'), publicKey: { ...evil.actor('badkey').publicKey, owner: halUri } } };
    for (const page of ['stolen', 'file', 'badkey']) assert.equal((await ivy('POST', '/api/resolve', { text: `${evil.url}/${page}` })).status, 502, page);
    await ivy('POST', '/api/resolve', { text: `${evil.url}/posing` });
    assert.equal((await ivy.ok('GET', `/api/users/${hal.remote}`)).user.name, 'The hal');

    // Unusual values are contained.
    evil.pages['/mal/song'] = { body: { ...song, name: 'x'.repeat(999), published: '2099-01-01T00:00:00Z', 'bsm:waveform': '<svg>', 'bsm:license': 'evil', 'bsm:plays': 'NaN', 'bsm:duration': -5, url: [...song.url, { type: 'Link', mediaType: 'text/html', href: 'javascript:alert(1)' }] } };
    const { url } = await ivy.ok('POST', '/api/resolve', { text: `${evil.url}/mal/song` });
    const saved = (await ivy.ok('GET', `/api/users${url.replace(/\/([^/]+)$/, '/tracks/$1')}`)).track;
    assert.equal(saved.title.length, 120);
    assert.deepEqual([saved.wave, saved.license, saved.plays, saved.duration], ['', 'all-rights-reserved', 0, 0]);
    assert.ok(saved.published <= Date.now() && saved.original.url.startsWith(evil.url));

    // Blocking removes everything and stops new messages.
    sites.a.app.db.run("UPDATE users SET admin = 1 WHERE handle = 'hal'");
    assert.equal((await ivy('PUT', `/api/admin/servers/${evil.host}/block`)).status, 403);
    await hal.ok('PUT', `/api/admin/servers/${evil.host}/block`);
    await settle();
    assert.equal(likes(), 0);
    assert.equal((await hal.ok('GET', `/api/tracks/${t.id}/comments`)).comments.length, 0);
    assert.equal(await post(like), 401);
    assert.equal((await hal('POST', '/api/resolve', { text: `${evil.url}/mal` })).status, 502);
  } finally { await evil.close(); }
});

test('what other software needs to find people', async () => {
  const jo = await join(sites.a, 'jo');
  const t = await publish(jo, sites.a, 'Findable');
  const get = async (url, accept = 'application/activity+json') => { const r = await fetch(sites.a.url + url, { headers: { Accept: accept } }); return { r, data: await r.json() }; };
  const finger = await get(`/.well-known/webfinger?resource=acct:jo@${sites.a.host}`);
  const self = finger.data.links.find((l) => l.rel === 'self').href;
  assert.equal(self, `${sites.a.url}/ap/users/jo`);
  assert.equal((await fetch(`${sites.a.url}/.well-known/webfinger?resource=acct:jo@elsewhere.example`)).status, 404);
  const actor = await get('/jo');
  assert.equal(actor.data.id, self, 'a profile link leads to the account');
  assert.match(actor.r.headers.get('content-type'), /activity\+json/);
  assert.ok(!JSON.stringify(actor.data).includes('PRIVATE'));
  const track = await get(t.url);
  assert.equal(track.data.type, 'Audio');
  assert.ok(track.data.attachment[0].url.endsWith('.m4a') && track.data.content.includes('Findable'));
  assert.match((await fetch(sites.a.url + t.url)).headers.get('content-type'), /html/, 'browsers still get the page');
  assert.equal((await get('/ap/nodeinfo/2.1')).data.software.name, 'briansstreamingmusic');
  assert.equal((await jo('POST', '/api/login', { handle: 'bob@x', password: '' })).status, 401);
});

test('requests never reach private addresses', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'nonsense']) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
  for (const url of ['http://example.com/', 'https://127.0.0.1/', 'https://[::1]/', 'https://2130706433/', 'https://0x7f.1/', 'https://example.com:8443/', 'https://a:b@example.com/', 'file:///etc/passwd', 'javascript:alert(1)']) assert.throws(() => checkUrl(url), undefined, url);
  await assert.rejects(open('https://localhost/'), /not a public address/);
});

test('settings and text from elsewhere', () => {
  assert.throws(() => configFromEnv({ FEDERATION: 'on' }), /PUBLIC_URL/);
  assert.throws(() => configFromEnv({ FEDERATION: 'on', PUBLIC_URL: 'http://x.example' }), /https/);
  assert.equal(configFromEnv({ FEDERATION: 'on', PUBLIC_URL: 'https://x.example/' }).publicUrl, 'https://x.example');
  assert.equal(htmlToText('<p>a &lt;b&gt;<br>c</p><p>d&#8217;s</p><script>x</script>'), 'a <b>\nc\n\nd’s');
});
