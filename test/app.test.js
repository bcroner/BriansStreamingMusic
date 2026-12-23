import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp, slugify } from '../src/app.js';
import { configFromEnv } from '../src/config.js';

const dir = mkdtempSync(path.join(tmpdir(), 'bsm-'));
const files = {};
let app, base;
const make = (name, ...args) => { files[name] = path.join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, files[name]]); };

before(async () => {
  make('tone.wav', '-f', 'lavfi', '-i', 'sine=80:d=3', '-f', 'lavfi', '-i', 'sine=6000:d=3', '-filter_complex', '[0][1]concat=v=0:a=1');
  make('song.flac', '-f', 'lavfi', '-i', 'anoisesrc=d=2:a=0.3');
  make('song.mp3', '-f', 'lavfi', '-i', 'sine=440:d=2');
  make('pic.png', '-f', 'lavfi', '-i', 'color=red:s=300x200', '-frames:v', '1');
  make('silent.mp4', '-f', 'lavfi', '-i', 'color=red:s=64x64:d=1');
  app = await createApp({ ...configFromEnv({ DATA_DIR: path.join(dir, 'data'), TRUST_PROXY: '1' }), maxUploadBytes: 2_000_000 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

let clients = 0;
function client() {
  const address = `10.0.${clients >> 8}.${clients++ & 255}`;
  let cookie = '';
  const call = async (method, url, body, headers = {}) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + url, {
      method, headers: { 'X-Requested-With': 'bsm', 'X-Forwarded-For': `1.2.3.4, ${address}`, ...(cookie && { Cookie: cookie }), ...(body !== undefined && !raw && { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const bytes = Buffer.from(await res.arrayBuffer());
    let data = null;
    try { data = JSON.parse(bytes); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, bytes, data };
  };
  call.ok = async (...args) => { const r = await call(...args); assert.ok(r.status < 300, `${args[0]} ${args[1]}: ${r.status} ${r.bytes.subarray(0, 200)}`); return r.data; };
  return call;
}
async function join(handle) { const c = client(); await c.ok('POST', '/api/join', { handle, name: `The ${handle}`, password: 'correct horse' }); return c; }
async function upload(c, name, details, as = name) {
  const { track } = await c.ok('POST', '/api/tracks', readFileSync(files[name]), { 'X-File-Name': encodeURIComponent(as) });
  await app.idle();
  return (await c.ok('PATCH', `/api/tracks/${track.id}`, details)).track;
}

test('slugs', () => {
  assert.equal(slugify("Don't Stop!  Café", 'x'), 'dont-stop-cafe');
  assert.equal(slugify('夜の音', 'x'), '夜の音');
  assert.equal(slugify('!!!', 'x'), 'x');
});

test('accounts', async () => {
  const c = await join('ann');
  assert.equal((await c.ok('GET', '/api/session')).me.handle, 'ann');
  assert.equal((await client()('POST', '/api/join', { handle: 'ANN', password: 'correct horse' })).status, 409);
  assert.equal((await client()('POST', '/api/join', { handle: 'admin', password: 'correct horse' })).status, 409);
  assert.equal((await client()('POST', '/api/join', { handle: 'a/b', password: 'correct horse' })).status, 400);
  assert.equal((await client()('POST', '/api/join', { handle: 'shorty', password: 'short' })).status, 400);
  assert.equal((await client()('POST', '/api/login', { handle: 'ann', password: 'wrong wrong' })).status, 401);
  assert.equal((await client()('POST', '/api/login', { handle: 'nobody', password: 'wrong wrong' })).status, 401);
  const second = client();
  await second.ok('POST', '/api/login', { handle: 'Ann', password: 'correct horse' });
  await c.ok('POST', '/api/me/password', { current: 'correct horse', password: 'battery staple' });
  assert.equal((await second.ok('GET', '/api/session')).me, null, 'other sessions end');
  assert.ok((await c.ok('GET', '/api/session')).me, 'this session stays');
  await c.ok('POST', '/api/logout');
  assert.equal((await c.ok('GET', '/api/session')).me, null);
  assert.equal(app.db.get('SELECT count(*) AS n FROM users WHERE password LIKE ?', '%horse%').n, 0);
});

test('guessing passwords is slowed down', async () => {
  const c = client();
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await c('POST', '/api/login', { handle: 'ghost', password: 'guess' })).status);
  assert.deepEqual([codes[9], codes[10]], [401, 429]);
});

test('changes from other sites are refused', async () => {
  const c = await join('csrf');
  assert.equal((await c('PATCH', '/api/me', { name: 'x' }, { 'X-Requested-With': '' })).status, 403);
});

test('uploading makes a stream, a waveform and a length', async () => {
  const c = await join('maker');
  const t = await upload(c, 'tone.wav', { title: 'Low then High', tags: ['Test Tone', 'Demo'], visibility: 'public' });
  assert.equal(t.status, 'ready');
  assert.equal(t.url, '/maker/low-then-high');
  assert.ok(Math.abs(t.duration - 6000) < 60, `duration ${t.duration}`);
  assert.deepEqual(t.tags.sort(), ['demo', 'test-tone']);
  assert.ok(t.loudness < 0 && t.loudness > -60);
  const wave = Buffer.from(t.wave, 'base64');
  assert.equal(wave.length, 2400);
  const at = (bin) => [...wave.subarray(bin * 4, bin * 4 + 4)];
  assert.ok(at(150)[1] > 150, `bass half is mostly low: ${at(150)}`);
  assert.ok(at(450)[3] > 150, `treble half is mostly high: ${at(450)}`);
  const full = await client()('GET', t.stream);
  assert.equal(full.headers.get('content-type'), 'audio/mp4');
  assert.equal(full.bytes.toString('latin1', 4, 8), 'ftyp');
  const part = await client()('GET', t.stream, undefined, { Range: 'bytes=10-19' });
  assert.equal(part.status, 206);
  assert.deepEqual(part.bytes, full.bytes.subarray(10, 20));
  assert.equal(part.headers.get('content-range'), `bytes 10-19/${full.bytes.length}`);
  assert.deepEqual((await client()('GET', t.stream, undefined, { Range: 'bytes=-5' })).bytes, full.bytes.subarray(-5));
  assert.equal((await client()('GET', t.stream, undefined, { Range: `bytes=${full.bytes.length}-` })).status, 416);
});

test('the original is kept byte for byte and only shared when allowed', async () => {
  const c = await join('keeper');
  const t = await upload(c, 'song.flac', { visibility: 'public' }, 'Ünï "x".flac');
  assert.deepEqual((await c('GET', `/media/original/${t.id}`)).bytes, readFileSync(files['song.flac']));
  assert.equal((await client()('GET', `/media/original/${t.id}`)).status, 403);
  await c.ok('PATCH', `/api/tracks/${t.id}`, { downloadable: true });
  const got = await client()('GET', `/media/original/${t.id}`);
  assert.equal(got.status, 200);
  assert.match(got.headers.get('content-disposition'), /^attachment;/);
});

test('files that are not audio are refused, playlists included', async () => {
  const c = await join('rogue');
  writeFileSync(files.secret = path.join(dir, 'secret.wav'), readFileSync(files['tone.wav']));
  const attacks = {
    text: 'hello', html: '<script>alert(1)</script>',
    m3u8: `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:10,\nfile://${files.secret}\n#EXT-X-ENDLIST\n`,
    concat: `ffconcat version 1.0\nfile '${files.secret}'\n`,
  };
  for (const [name, content] of Object.entries(attacks)) {
    const { track } = await c.ok('POST', '/api/tracks', Buffer.from(content), { 'X-File-Name': `${name}.wav` });
    await app.idle();
    const now = (await c.ok('GET', `/api/tracks/${track.id}`)).track;
    assert.equal(now.status, 'failed', name);
    assert.ok(now.error && !now.error.includes(dir), now.error);
  }
  const { track } = await c.ok('POST', '/api/tracks', readFileSync(files['silent.mp4']), { 'X-File-Name': 'v.mp4' });
  await app.idle();
  assert.equal((await c.ok('GET', `/api/tracks/${track.id}`)).track.error, 'There is no audio in this file.');
  assert.equal((await client()('POST', '/api/tracks', Buffer.from('x'))).status, 401);
  assert.equal((await c('POST', '/api/tracks', Buffer.alloc(0))).status, 400);
  const before = readdirSync(path.join(dir, 'data', 'originals')).length;
  const big = await c('POST', '/api/tracks', Buffer.alloc(2_000_001)).catch(() => ({ status: 413 }));
  assert.equal(big.status, 413);
  assert.equal(readdirSync(path.join(dir, 'data', 'originals')).length, before, 'nothing left behind');
});

test('private tracks need the link everywhere', async () => {
  const c = await join('shy');
  const other = await join('nosy');
  const t = await upload(c, 'song.mp3', { title: 'Hidden Gem' });
  assert.equal(t.visibility, 'private');
  const secret = /s=([\w-]+)/.exec(t.url)[1];
  for (const url of [`/api/tracks/${t.id}`, `/api/users/shy/tracks/hidden-gem`, `/media/stream/${t.id}.m4a`, `/api/tracks/${t.id}/comments`, `/shy/hidden-gem`]) {
    assert.equal((await other('GET', url)).status, 404, url);
    assert.equal((await other('GET', `${url}?s=wrong`)).status, 404, url);
    assert.equal((await other('GET', `${url}?s=${secret}`)).status, 200, url);
  }
  assert.ok(!(await other('GET', '/shy/hidden-gem')).bytes.includes('Hidden Gem'), 'the page does not leak the title');
  assert.equal((await other('PUT', `/api/tracks/${t.id}/like`)).status, 404);
  for (const url of ['/api/tracks', '/api/search?q=hidden', '/api/users/shy/tracks', '/shy/feed.xml']) assert.ok(!(await other('GET', url)).bytes.includes(t.id), url);
  await other.ok('PUT', `/api/tracks/${t.id}/like?s=${secret}`);
  assert.equal((await client()('GET', '/api/users/nosy/likes')).data.tracks.length, 0, 'liking does not reveal it');
  const { playlist } = await c.ok('POST', '/api/playlists', { title: 'Mix' });
  await c.ok('PUT', `/api/playlists/${playlist.id}/tracks/${t.id}`);
  assert.equal((await other.ok('GET', '/api/users/shy/playlists/mix')).playlist.tracks.length, 0);
  assert.equal((await c.ok('GET', '/api/users/shy/playlists/mix')).playlist.tracks.length, 1);
  await c.ok('PATCH', `/api/tracks/${t.id}`, { resetSecret: true });
  assert.equal((await other('GET', `/api/tracks/${t.id}?s=${secret}`)).status, 404, 'old link stops working');
});

test("people can't change each other's things", async () => {
  const a = await join('owner1');
  const b = await join('other1');
  const t = await upload(a, 'song.mp3', { title: 'Mine', visibility: 'public' });
  const { playlist } = await a.ok('POST', '/api/playlists', { title: 'P' });
  const { comment } = await a.ok('POST', `/api/tracks/${t.id}/comments`, { body: 'hi', at: 5 });
  for (const [method, url, body] of [['PATCH', `/api/tracks/${t.id}`, { title: 'x' }], ['DELETE', `/api/tracks/${t.id}`], ['PUT', `/api/tracks/${t.id}/art`, readFileSync(files['pic.png'])], ['PATCH', `/api/playlists/${playlist.id}`, { title: 'x' }], ['DELETE', `/api/playlists/${playlist.id}`], ['PUT', `/api/playlists/${playlist.id}/tracks/${t.id}`], ['DELETE', `/api/comments/${comment.id}`]]) {
    assert.equal((await b(method, url, body)).status, 404, `${method} ${url}`);
  }
  assert.equal((await b('GET', '/api/admin/reports')).status, 403);
  assert.equal((await b('POST', `/api/admin/tracks/${t.id}/remove`, { reason: 'x' })).status, 403);
});

test('likes, reposts, follows, comments, plays and the feed', async () => {
  const a = await join('artist');
  const b = await join('booster');
  const c = await join('chum');
  const t = await upload(a, 'song.mp3', { title: 'Hit', visibility: 'public' });
  await b.ok('PUT', '/api/users/artist/follow');
  await c.ok('PUT', '/api/users/booster/follow');
  assert.equal((await a('PUT', '/api/users/artist/follow')).status, 400);
  assert.deepEqual((await b.ok('GET', '/api/feed')).tracks.map((x) => x.id), [t.id]);
  assert.equal((await c.ok('GET', '/api/feed')).tracks.length, 0);
  await b.ok('PUT', `/api/tracks/${t.id}/like`);
  assert.equal((await b.ok('PUT', `/api/tracks/${t.id}/like`)).count, 1, 'liking twice counts once');
  await b.ok('PUT', `/api/tracks/${t.id}/repost`);
  const [reposted] = (await c.ok('GET', '/api/feed')).tracks;
  assert.equal(reposted.repostedBy.handle, 'booster');
  const { comment } = await b.ok('POST', `/api/tracks/${t.id}/comments`, { body: '<img src=x onerror=alert(1)>', at: 999999 });
  assert.equal(comment.at, t.duration, 'time is kept inside the track');
  assert.deepEqual((await a.ok('GET', '/api/activity')).activity.map((x) => x.kind), ['comment', 'repost', 'like', 'follow']);
  assert.equal((await a.ok('GET', '/api/session')).me.unseen, 0);
  assert.equal((await b.ok('POST', `/api/tracks/${t.id}/play`)).counted, true);
  assert.equal((await b.ok('POST', `/api/tracks/${t.id}/play`)).counted, false, 'once an hour each');
  assert.equal((await a.ok('POST', `/api/tracks/${t.id}/play`)).counted, false, 'your own plays do not count');
  await client().ok('POST', `/api/tracks/${t.id}/play`);
  assert.equal((await a.ok('GET', `/api/tracks/${t.id}`)).track.plays, 2);
  assert.equal((await b.ok('GET', '/api/tracks?sort=top')).tracks[0].id, t.id);
  assert.equal((await a.ok('GET', '/api/me/tracks')).tracks[0].playsThisWeek, 2);
  await a.ok('DELETE', `/api/comments/${comment.id}`);
});

test('playlists keep their order', async () => {
  const c = await join('dj');
  const list = [];
  for (const title of ['One', 'Two', 'Three']) list.push(await upload(c, 'song.mp3', { title, visibility: 'public' }));
  const { playlist } = await c.ok('POST', '/api/playlists', { title: 'Set!' });
  for (const t of list) await c.ok('PUT', `/api/playlists/${playlist.id}/tracks/${t.id}`);
  const order = [list[2], list[0], list[1]].map((t) => t.id);
  assert.deepEqual((await c.ok('PATCH', `/api/playlists/${playlist.id}`, { order })).playlist.tracks.map((t) => t.id), order);
  assert.equal((await client()('GET', '/api/users/dj/playlists/set')).status, 200);
});

test('search, tags and links that survive a new title', async () => {
  const c = await join('finder');
  const t = await upload(c, 'song.mp3', { title: '100% Pure_Gold', genre: 'Dub', tags: ['Deep Dub'], visibility: 'public' });
  const ids = async (q) => (await client().ok('GET', `/api/search?q=${encodeURIComponent(q)}`)).tracks.map((x) => x.id);
  assert.deepEqual(await ids('100%'), [t.id]);
  assert.deepEqual(await ids('gold finder'), [t.id]);
  assert.deepEqual(await ids('deep-dub'), [t.id]);
  assert.deepEqual(await ids('e_gold'), [t.id]);
  assert.deepEqual(await ids('p_re'), [], 'an underscore is not a wildcard');
  assert.equal((await client().ok('GET', '/api/tracks?tag=Deep Dub')).tracks.length, 1);
  assert.equal((await client().ok('GET', '/api/search?q=finder')).people[0].handle, 'finder');
  assert.equal((await c.ok('PATCH', `/api/tracks/${t.id}`, { title: 'Renamed' })).track.slug, t.slug);
});

test('pictures are re-encoded square', async () => {
  const c = await join('painter');
  const t = await upload(c, 'song.mp3', { title: 'Art', visibility: 'public' });
  const { track } = await c.ok('PUT', `/api/tracks/${t.id}/art`, readFileSync(files['pic.png']));
  const art = await client()('GET', track.art);
  assert.equal(art.bytes.readUInt16BE(0), 0xffd8);
  assert.equal((await c('PUT', `/api/tracks/${t.id}/art`, Buffer.from('<svg onload="alert(1)"/>'))).status, 400);
  const { me } = await c.ok('PUT', '/api/me/avatar', readFileSync(files['pic.png']));
  assert.equal((await client()('GET', me.avatar)).status, 200);
});

test('pages, podcast feed and embeds', async () => {
  const c = await join('caster');
  const t = await upload(c, 'song.mp3', { title: 'A <b> & "C" $& ', description: '</script><script>alert(1)</script>', visibility: 'public' });
  const page = (await client()('GET', t.url)).bytes.toString();
  assert.ok(page.includes('A &lt;b&gt; &amp; &quot;C&quot; $&amp; by The caster'));
  assert.ok(!page.includes('<script>alert'));
  const rss = await client()('GET', '/caster/feed.xml');
  writeFileSync(path.join(dir, 'feed.xml'), rss.bytes);
  execFileSync('python3', ['-c', 'import sys,xml.dom.minidom as m;d=m.parse(sys.argv[1]);assert d.getElementsByTagName("item")[0].getElementsByTagName("title")[0].firstChild.data.startswith("A <b>")', path.join(dir, 'feed.xml')]);
  const embed = await client()('GET', `/embed/${t.id}`);
  assert.match(embed.headers.get('content-security-policy'), /frame-ancestors \*/);
  assert.match((await client()('GET', '/')).headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const o = await client().ok('GET', `/oembed?url=${encodeURIComponent(base + t.url)}`);
  assert.ok(o.html.includes(`/embed/${t.id}`) && !o.html.includes('<b>'));
  assert.equal((await client()('GET', '/oembed?url=https://example.com/a/b')).status, 404);
  assert.equal((await client()('GET', '/nobody-here')).status, 404);
  for (const url of ['/static/..%2fserver.js', '/static/%2e%2e%2fpackage.json', '/static/fonts/..%2f..%2fserver.js', '/media/avatar/..%2f..%2fmusic.db.jpg', '/%']) assert.ok([400, 404].includes((await client()('GET', url)).status), url);
});

test('reports, take-downs and suspensions', async () => {
  const a = await join('mod');
  const b = await join('copycat');
  app.db.run("UPDATE users SET admin = 1 WHERE handle = 'mod'");
  const t = await upload(b, 'song.mp3', { title: 'Stolen', visibility: 'public' });
  assert.equal((await client()('POST', `/api/tracks/${t.id}/report`, { kind: 'copyright', body: 'This is my song.' })).status, 400, 'needs contact');
  await client().ok('POST', `/api/tracks/${t.id}/report`, { kind: 'copyright', body: 'This is my song.', contact: 'me@example.com' });
  const [r] = (await a.ok('GET', '/api/admin/reports')).reports;
  assert.equal(r.track.id, t.id);
  await a.ok('POST', `/api/admin/tracks/${t.id}/remove`, { reason: 'Copyright claim' });
  assert.equal((await client()('GET', t.stream)).status, 404);
  assert.equal((await b.ok('GET', `/api/tracks/${t.id}`)).track.removed, 'Copyright claim');
  await a.ok('POST', `/api/admin/tracks/${t.id}/restore`);
  assert.equal((await client()('GET', t.stream)).status, 200);
  await a.ok('POST', '/api/admin/users/copycat/suspend');
  assert.equal((await client()('GET', t.stream)).status, 404);
  assert.equal((await client()('GET', '/api/users/copycat')).status, 404);
  assert.equal((await b.ok('GET', '/api/session')).me, null);
  assert.equal((await client()('POST', '/api/login', { handle: 'copycat', password: 'correct horse' })).status, 403);
});

test('export has everything, and deleting an account removes its files', async () => {
  const c = await join('leaver');
  const t = await upload(c, 'song.mp3', { title: 'Bye', visibility: 'public' });
  await c.ok('PUT', `/api/tracks/${t.id}/like`);
  const out = await c.ok('GET', '/api/me/export');
  assert.equal(out.tracks[0].title, 'Bye');
  assert.equal(out.likes[0].title, 'Bye');
  assert.equal((await c('POST', '/api/me/delete', { password: 'nope' })).status, 403);
  await c.ok('POST', '/api/me/delete', { password: 'correct horse' });
  for (const folder of ['originals', 'streams', 'images']) assert.ok(!readdirSync(path.join(dir, 'data', folder)).some((f) => f.includes(t.id)), folder);
  assert.equal(app.db.get('SELECT count(*) AS n FROM tracks WHERE id = ?', t.id).n, 0);
});

test('storage quota', async () => {
  const small = await createApp({ ...configFromEnv({ DATA_DIR: path.join(dir, 'quota'), TRUST_PROXY: '1' }), quotaBytes: readFileSync(files['song.mp3']).length + 10 });
  await new Promise((r) => small.server.listen(0, '127.0.0.1', r));
  const keep = base;
  base = `http://127.0.0.1:${small.server.address().port}`;
  try {
    const c = await join('hoarder');
    await c.ok('POST', '/api/tracks', readFileSync(files['song.mp3']));
    assert.equal((await c('POST', '/api/tracks', readFileSync(files['song.mp3']))).status, 413);
  } finally { base = keep; await small.close(); }
});
