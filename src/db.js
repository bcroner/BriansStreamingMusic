import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

// Each entry runs once, in order. Add new ones at the end; never edit an old one.
const MIGRATIONS = [`
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL,
  avatar INTEGER NOT NULL DEFAULT 0,
  admin INTEGER NOT NULL DEFAULT 0,
  suspended INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  expires INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE TABLE tracks (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  genre TEXT NOT NULL DEFAULT '',
  license TEXT NOT NULL DEFAULT 'all-rights-reserved',
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('public','private')),
  secret TEXT NOT NULL,
  downloadable INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','ready','failed')),
  error TEXT NOT NULL DEFAULT '',
  removed TEXT,
  duration INTEGER NOT NULL DEFAULT 0,
  loudness REAL,
  wave TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0,
  file_name TEXT NOT NULL,
  art INTEGER NOT NULL DEFAULT 0,
  plays INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  published INTEGER,
  UNIQUE (user_id, slug)
);
CREATE INDEX tracks_published ON tracks(published DESC);
CREATE TABLE tags (
  track_id TEXT NOT NULL REFERENCES tracks ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (track_id, tag)
);
CREATE INDEX tags_tag ON tags(tag);
CREATE TABLE likes (
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  track_id TEXT NOT NULL REFERENCES tracks ON DELETE CASCADE,
  created INTEGER NOT NULL,
  PRIMARY KEY (user_id, track_id)
);
CREATE INDEX likes_track ON likes(track_id);
CREATE TABLE reposts (
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  track_id TEXT NOT NULL REFERENCES tracks ON DELETE CASCADE,
  created INTEGER NOT NULL,
  PRIMARY KEY (user_id, track_id)
);
CREATE INDEX reposts_track ON reposts(track_id);
CREATE TABLE follows (
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  created INTEGER NOT NULL,
  PRIMARY KEY (user_id, target_id)
);
CREATE INDEX follows_target ON follows(target_id);
CREATE TABLE comments (
  id INTEGER PRIMARY KEY,
  track_id TEXT NOT NULL REFERENCES tracks ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  at INTEGER NOT NULL,
  body TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX comments_track ON comments(track_id, at);
CREATE TABLE playlists (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','private')),
  secret TEXT NOT NULL,
  created INTEGER NOT NULL,
  UNIQUE (user_id, slug)
);
CREATE TABLE playlist_tracks (
  playlist_id TEXT NOT NULL REFERENCES playlists ON DELETE CASCADE,
  track_id TEXT NOT NULL REFERENCES tracks ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, track_id)
);
CREATE INDEX playlist_tracks_track ON playlist_tracks(track_id);
CREATE TABLE plays (
  track_id TEXT NOT NULL REFERENCES tracks ON DELETE CASCADE,
  hour INTEGER NOT NULL,
  listener TEXT NOT NULL,
  PRIMARY KEY (track_id, hour, listener)
) WITHOUT ROWID;
CREATE INDEX plays_hour ON plays(hour);
CREATE TABLE activity (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  actor_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  kind TEXT NOT NULL,
  track_id TEXT REFERENCES tracks ON DELETE CASCADE,
  comment_id INTEGER REFERENCES comments ON DELETE CASCADE,
  seen INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);
CREATE INDEX activity_user ON activity(user_id, id DESC);
CREATE TABLE reports (
  id INTEGER PRIMARY KEY,
  track_id TEXT NOT NULL REFERENCES tracks ON DELETE CASCADE,
  reporter_id INTEGER REFERENCES users ON DELETE SET NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  closed INTEGER,
  created INTEGER NOT NULL
);
`, `
ALTER TABLE users ADD COLUMN domain TEXT;
ALTER TABLE users ADD COLUMN actor_uri TEXT;
ALTER TABLE users ADD COLUMN inbox TEXT;
ALTER TABLE users ADD COLUMN shared_inbox TEXT;
ALTER TABLE users ADD COLUMN outbox TEXT;
ALTER TABLE users ADD COLUMN key_id TEXT;
ALTER TABLE users ADD COLUMN public_key TEXT;
ALTER TABLE users ADD COLUMN private_key TEXT;
ALTER TABLE users ADD COLUMN web_url TEXT;
ALTER TABLE users ADD COLUMN image_url TEXT;
ALTER TABLE users ADD COLUMN refreshed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN listed INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX users_actor ON users(actor_uri);
CREATE INDEX users_key ON users(key_id);
CREATE INDEX users_domain ON users(domain);
ALTER TABLE tracks ADD COLUMN uri TEXT;
ALTER TABLE tracks ADD COLUMN web_url TEXT;
ALTER TABLE tracks ADD COLUMN stream_url TEXT;
ALTER TABLE tracks ADD COLUMN stream_type TEXT;
ALTER TABLE tracks ADD COLUMN image_url TEXT;
ALTER TABLE tracks ADD COLUMN comments_url TEXT;
ALTER TABLE tracks ADD COLUMN remote_likes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tracks ADD COLUMN remote_reposts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tracks ADD COLUMN remote_plays INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tracks ADD COLUMN refreshed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tracks ADD COLUMN federated INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX tracks_uri ON tracks(uri);
ALTER TABLE comments ADD COLUMN uri TEXT;
ALTER TABLE comments ADD COLUMN synced INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX comments_uri ON comments(uri);
ALTER TABLE follows ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;
CREATE TABLE servers (
  domain TEXT PRIMARY KEY,
  blocked INTEGER NOT NULL DEFAULT 0,
  fails INTEGER NOT NULL DEFAULT 0,
  next INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  inbox TEXT NOT NULL,
  key_id TEXT NOT NULL,
  private_key TEXT NOT NULL,
  body TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);
CREATE INDEX deliveries_domain ON deliveries(domain, id);
CREATE TABLE meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE retired_handles (handle TEXT PRIMARY KEY);
`];

export function openDb(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const raw = new DatabaseSync(path.join(dataDir, 'music.db'));
  raw.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const cache = new Map();
  const prepare = (sql) => {
    let statement = cache.get(sql);
    if (!statement) cache.set(sql, statement = raw.prepare(sql));
    return statement;
  };
  const db = {
    get: (sql, ...args) => prepare(sql).get(...args),
    all: (sql, ...args) => prepare(sql).all(...args),
    run: (sql, ...args) => prepare(sql).run(...args),
    tx(fn) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        raw.exec('COMMIT');
        return result;
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => raw.close(),
  };
  for (let v = db.get('PRAGMA user_version').user_version; v < MIGRATIONS.length; v++) {
    db.tx(() => { raw.exec(MIGRATIONS[v]); raw.exec(`PRAGMA user_version=${v + 1}`); });
  }
  return db;
}
