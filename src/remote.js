// Requests to other servers. Addresses come from strangers, so nothing here may reach this machine or
// its private network: the address is checked at the moment of connecting, for every redirect too.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import { createHash, createPublicKey, createSign, createVerify, timingSafeEqual } from 'node:crypto';

const blocked4 = new net.BlockList();
for (const range of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4']) {
  const [address, bits] = range.split('/');
  blocked4.addSubnet(address, Number(bits), 'ipv4');
}
const public6 = new net.BlockList();
public6.addSubnet('2000::', 3, 'ipv6');
const blocked6 = new net.BlockList();
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) blocked6.addSubnet(address, bits, 'ipv6');

export function isPublicAddress(ip) {
  if (net.isIPv4(ip)) return !blocked4.check(ip, 'ipv4');
  return net.isIPv6(ip) && public6.check(ip, 'ipv6') && !blocked6.check(ip, 'ipv6');
}

function guardedLookup(hostname, options, done) {
  dns.lookup(hostname, { ...options, all: true }, (error, list) => {
    if (error) return done(error);
    if (!list.length || list.some((entry) => !isPublicAddress(entry.address))) return done(new Error(`${hostname} is not a public address`));
    return options.all ? done(null, list) : done(null, list[0].address, list[0].family);
  });
}

export class RemoteError extends Error {
  constructor(message, status = 0) { super(message); this.status = status; }
}

export function checkUrl(value, insecure = false) {
  let url;
  try { url = new URL(value); } catch { throw new RemoteError('Not a web address'); }
  if (url.username || url.password) throw new RemoteError('Addresses with passwords are not allowed');
  if (insecure && url.protocol === 'http:') return url;
  if (url.protocol !== 'https:' || url.port) throw new RemoteError('Only plain https addresses are allowed');
  if (net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) throw new RemoteError('Only named servers are allowed');
  return url;
}

// Resolves with the raw response. `headers` may be a function of the URL, so each redirect is signed afresh.
export async function open(address, { method = 'GET', headers = {}, body, insecure = false, redirects = 3, timeoutMs = 10_000, signal } = {}) {
  let url = checkUrl(address, insecure);
  for (let hop = 0; ; hop++) {
    const response = await new Promise((resolve, reject) => {
      const request = (url.protocol === 'http:' ? http : https).request(url, {
        method, agent: false, signal, headers: typeof headers === 'function' ? headers(url) : headers, ...(!insecure && { lookup: guardedLookup }),
      }, resolve);
      request.setTimeout(timeoutMs, () => request.destroy(new RemoteError('The other server took too long')));
      request.on('error', reject);
      request.end(body);
    });
    const { statusCode, headers: { location } } = response;
    if (![301, 302, 303, 307, 308].includes(statusCode) || !location) return Object.assign(response, { finalUrl: url.href });
    response.resume();
    if (method !== 'GET' || hop >= redirects) throw new RemoteError('Too many redirects');
    url = checkUrl(new URL(location, url).href, insecure);
  }
}

export async function readAll(response, limit, timeoutMs = 20_000) {
  const timer = setTimeout(() => response.destroy(new RemoteError('The other server took too long')), timeoutMs);
  try {
    const parts = [];
    let size = 0;
    for await (const part of response) {
      if ((size += part.length) > limit) throw new RemoteError('The answer was too large');
      parts.push(part);
    }
    return Buffer.concat(parts);
  } finally { clearTimeout(timer); response.destroy(); }
}

// ---- HTTP signatures (draft-cavage-http-signatures-12, the form servers in use today accept) ----
export function signedHeaders({ method, url, body, keyId, privateKey, headers = {} }) {
  const signed = { host: url.host, date: new Date().toUTCString(), ...(body !== undefined && { digest: `SHA-256=${createHash('sha256').update(body).digest('base64')}` }) };
  const text = [`(request-target): ${method.toLowerCase()} ${url.pathname}${url.search}`, ...Object.entries(signed).map(([name, value]) => `${name}: ${value}`)].join('\n');
  const signature = createSign('RSA-SHA256').update(text).sign(privateKey, 'base64');
  return { ...headers, ...signed, signature: `keyId="${keyId}",algorithm="rsa-sha256",headers="(request-target) ${Object.keys(signed).join(' ')}",signature="${signature}"` };
}

export function parseSignature(req, body, host) {
  const fields = Object.fromEntries([...String(req.headers.signature || '').matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  if (!fields.keyId || !fields.signature) throw new RemoteError('The message is not signed');
  if (fields.algorithm && !['rsa-sha256', 'hs2019'].includes(fields.algorithm)) throw new RemoteError('Unknown signature type');
  const names = (fields.headers || '').toLowerCase().split(' ');
  for (const name of ['(request-target)', 'host', 'date', 'digest']) if (!names.includes(name)) throw new RemoteError(`The signature must cover ${name}`);
  if (!(Math.abs(Date.now() - Date.parse(req.headers.date)) < 3600_000)) throw new RemoteError('The message is too old, or a clock is wrong');
  const sent = /(?:^|,)\s*sha-256=([\w+/=]+)/i.exec(req.headers.digest || '')?.[1] || '';
  const actual = createHash('sha256').update(body).digest();
  const claimed = Buffer.from(sent, 'base64');
  if (claimed.length !== actual.length || !timingSafeEqual(claimed, actual)) throw new RemoteError('The message was changed on the way');
  const text = names.map((name) => {
    if (name === '(request-target)') return `${name}: ${req.method.toLowerCase()} ${req.url}`;
    // A message meant for another server must not work here, so our own name goes in, not the one sent.
    if (name === 'host') return `host: ${host}`;
    if (typeof req.headers[name] !== 'string') throw new RemoteError(`The signature covers ${name}, which is missing`);
    return `${name}: ${req.headers[name]}`;
  }).join('\n');
  return {
    keyId: fields.keyId,
    matches(publicKey) {
      try {
        const key = createPublicKey(publicKey);
        return key.asymmetricKeyType === 'rsa' && createVerify('RSA-SHA256').update(text).verify(key, fields.signature, 'base64');
      } catch { return false; }
    },
  };
}
