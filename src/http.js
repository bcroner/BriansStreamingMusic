import { createReadStream, createWriteStream } from 'node:fs';
import { stat, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const fail = (status, message) => { throw new HttpError(status, message); };

export function router() {
  const routes = [];
  return {
    on(method, pattern, handler) {
      const names = [];
      const source = pattern.replace(/[.]/g, '\\.').replace(/:(\w+)/g, (_, name) => { names.push(name); return '([^/]+)'; });
      routes.push({ method, regex: new RegExp(`^${source}$`), names, handler });
    },
    find(method, path) {
      for (const route of routes) {
        if (route.method !== method) continue;
        const match = route.regex.exec(path);
        if (match) return { handler: route.handler, params: Object.fromEntries(route.names.map((n, i) => [n, match[i + 1]])) };
      }
      return null;
    },
  };
}

export async function readJson(req, limit = 256 * 1024) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) fail(415, 'Send JSON.');
  const parts = [];
  let size = 0;
  for await (const part of req) {
    if ((size += part.length) > limit) fail(413, 'That is too much text.');
    parts.push(part);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { fail(400, 'The JSON could not be read.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Send a JSON object.');
  return body;
}

// Streams the request body to a file, never holding more than a chunk in memory.
export async function saveBody(req, file, limit, message) {
  if (Number(req.headers['content-length']) > limit) fail(413, message);
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _, next) {
      bytes += chunk.length;
      next(bytes > limit ? new HttpError(413, message) : null, chunk);
    },
  });
  try {
    await pipeline(req, meter, createWriteStream(file, { flags: 'wx' }));
    if (!bytes) fail(400, 'The file is empty.');
  } catch (error) {
    await rm(file, { force: true });
    throw error;
  }
  return bytes;
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start > end || start >= size ? 'invalid' : { start, end };
}

export async function sendFile(req, res, file, headers) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) fail(404, 'Not found.');
  const etag = `"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Accept-Ranges', 'bytes');
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  if (req.headers['if-none-match'] === etag) return res.writeHead(304).end();
  const usable = !req.headers['if-range'] || req.headers['if-range'] === etag;
  const range = usable ? parseRange(req.headers.range, info.size) : null;
  if (range === 'invalid') return res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
  const { start, end } = range || { start: 0, end: info.size - 1 };
  res.writeHead(range ? 206 : 200, {
    'Content-Length': info.size ? end - start + 1 : 0,
    ...(range && { 'Content-Range': `bytes ${start}-${end}/${info.size}` }),
  });
  if (req.method === 'HEAD' || !info.size) return res.end();
  await pipeline(createReadStream(file, { start, end }), res).catch(() => res.destroy()); // listener skipped away
}

export const escapeXml = (text) => String(text)
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
