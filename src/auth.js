import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SESSION_MS = 90 * 24 * 3600 * 1000;

export const token = (bytes = 24) => randomBytes(bytes).toString('base64url');
export const sha256 = (text) => createHash('sha256').update(text).digest('hex');

export function newId() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32 characters, so % has no bias
  return Array.from(randomBytes(12), (b) => alphabet[b % 32]).join('');
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, 32, COST);
  return `${salt.toString('base64')}:${key.toString('base64')}`;
}

const DUMMY = `${Buffer.alloc(16).toString('base64')}:${Buffer.alloc(32).toString('base64')}`;

// Pass undefined for an unknown account: it takes as long and returns false.
export async function checkPassword(password, stored = DUMMY) {
  const [salt, key] = stored.split(':').map((part) => Buffer.from(part, 'base64'));
  const actual = await scrypt(password.normalize('NFKC'), salt, 32, COST);
  return timingSafeEqual(actual, key) && stored !== DUMMY;
}

export function createSession(db, userId) {
  const value = token(32);
  db.run('INSERT INTO sessions VALUES (?,?,?)', sha256(value), userId, Date.now() + SESSION_MS);
  return { value, maxAge: SESSION_MS / 1000 };
}

export function sessionUser(db, value) {
  if (!value) return null;
  return db.get(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires > ? AND u.suspended = 0`, sha256(value), Date.now()) || null;
}

export function rateLimiter() {
  const buckets = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets) if (bucket.reset < now) buckets.delete(key);
  }, 60_000);
  timer.unref();
  return {
    // True while the caller is within `max` hits per `ms`.
    hit(key, max, ms) {
      const now = Date.now();
      let bucket = buckets.get(key);
      if (!bucket || bucket.reset < now) buckets.set(key, bucket = { count: 0, reset: now + ms });
      return ++bucket.count <= max;
    },
    stop: () => clearInterval(timer),
  };
}
