import path from 'node:path';

const number = (value, fallback) => {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Expected a non-negative number, got "${value}"`);
  return n;
};

export function configFromEnv(env = {}) {
  const publicUrl = (env.PUBLIC_URL || '').replace(/\/+$/, '');
  const federation = env.FEDERATION === 'on';
  if (federation && !/^https:\/\/[a-z0-9.-]+$/.test(publicUrl)) {
    throw new Error('FEDERATION=on needs PUBLIC_URL set to your permanent https address, such as https://music.example.com');
  }
  return {
    federation, // connects to other servers; see "Connecting to other servers" in the README
    port: number(env.PORT, 8080),
    host: env.HOST || '0.0.0.0',
    dataDir: path.resolve(env.DATA_DIR || 'data'),
    // The address people use, such as https://music.example.com. Turns on Secure cookies when https.
    publicUrl,
    siteName: env.SITE_NAME || "Brian's Streaming Music",
    registration: env.REGISTRATION !== 'closed',
    maxUploadBytes: number(env.MAX_UPLOAD_MB, 1024) * 1024 * 1024,
    quotaBytes: number(env.QUOTA_MB, 0) * 1024 * 1024, // per account; 0 means no limit
    bitrate: number(env.STREAM_KBPS, 160),
    trustProxy: env.TRUST_PROXY === '1',
    ffmpeg: env.FFMPEG || 'ffmpeg',
    ffprobe: env.FFPROBE || 'ffprobe',
  };
}
