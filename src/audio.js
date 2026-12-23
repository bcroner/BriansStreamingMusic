import { spawn } from 'node:child_process';
import { rename, rm, open } from 'node:fs/promises';

// Uploads are untrusted. ffmpeg also understands playlist formats that can read other files or
// fetch addresses, so only real audio containers and only the file protocol are allowed.
const AUDIO_FORMATS = 'wav,w64,mp3,flac,ogg,mov,aiff,aac,matroska,caf,asf,wv,ape';
const INPUT_GUARD = (formats) => ['-protocol_whitelist', 'file', '-format_whitelist', formats];
const PCM_RATE = 22050;
const CHUNK = 512;
export const WAVE_BINS = 600;

function run(command, args, { timeoutMs, onData } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', onData || ((d) => { if (out.length < 1e6) out += d; }));
    child.stderr.on('data', (d) => { err = (err + d).slice(-16384); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ out, err });
      else reject(Object.assign(new Error(timedOut ? 'Took too long' : err.trim().split('\n').pop()), { stderr: err, timedOut }));
    });
  });
}

export async function checkTools(config) {
  for (const tool of [config.ffmpeg, config.ffprobe]) {
    try {
      await run(tool, ['-version'], { timeoutMs: 10_000 });
    } catch {
      throw new Error(`Could not run "${tool}". Install ffmpeg, or set FFMPEG and FFPROBE to its location.`);
    }
  }
}

// Collects peak level and low/mid/high balance while PCM streams past, then folds it into WAVE_BINS.
export function waveAnalyser() {
  const kLow = 1 - Math.exp(-2 * Math.PI * 180 / PCM_RATE);
  const kHigh = 1 - Math.exp(-2 * Math.PI * 2200 / PCM_RATE);
  const chunks = [];
  let low1 = 0, low2 = 0, high1 = 0, mid1 = 0, mid2 = 0;
  let peak = 0, sumLow = 0, sumMid = 0, sumHigh = 0, n = 0, total = 0;
  let carry = null;
  const flush = () => {
    if (n) chunks.push([peak, sumLow, sumMid, sumHigh]);
    peak = sumLow = sumMid = sumHigh = n = 0;
  };
  return {
    push(buffer) {
      if (carry) { buffer = Buffer.concat([carry, buffer]); carry = null; }
      if (buffer.length % 2) { carry = buffer.subarray(buffer.length - 1); buffer = buffer.subarray(0, -1); }
      for (let i = 0; i < buffer.length; i += 2) {
        const x = buffer.readInt16LE(i) / 32768;
        low1 += kLow * (x - low1);
        low2 += kLow * (low1 - low2);
        high1 += kHigh * (x - high1);
        const high = x - high1;
        // Two high-pass steps, so bass doesn't leak into the middle band.
        mid1 += kLow * (high1 - mid1);
        const above = high1 - mid1;
        mid2 += kLow * (above - mid2);
        const mid = above - mid2;
        if (x > peak) peak = x; else if (-x > peak) peak = -x;
        sumLow += low2 * low2; sumMid += mid * mid; sumHigh += high * high;
        total++;
        if (++n === CHUNK) flush();
      }
    },
    finish() {
      flush();
      const wave = Buffer.alloc(WAVE_BINS * 4);
      const loudest = chunks.reduce((m, c) => Math.max(m, c[0]), 0) || 1;
      for (let b = 0; b < WAVE_BINS && chunks.length; b++) {
        const from = Math.floor(b * chunks.length / WAVE_BINS);
        const to = Math.max(from + 1, Math.floor((b + 1) * chunks.length / WAVE_BINS));
        let level = 0, l = 0, m = 0, h = 0;
        for (let c = from; c < to; c++) {
          level += chunks[c][0]; l += chunks[c][1]; m += chunks[c][2]; h += chunks[c][3];
        }
        level /= to - from;
        // High frequencies carry little energy for how loud they sound, so weight them up.
        l = Math.sqrt(l); m = Math.sqrt(m) * 1.1; h = Math.sqrt(h) * 1.9;
        const sum = l + m + h || 1;
        wave[b * 4] = Math.round(255 * Math.min(1, level / loudest));
        wave[b * 4 + 1] = Math.round(255 * l / sum);
        wave[b * 4 + 2] = Math.round(255 * m / sum);
        wave[b * 4 + 3] = Math.round(255 * h / sum);
      }
      return { wave: wave.toString('base64'), durationMs: Math.round(total / PCM_RATE * 1000) };
    },
  };
}

// Makes the streaming copy and the waveform in one pass. Returns { durationMs, loudness, wave }.
export async function processAudio(config, input, output) {
  const guard = INPUT_GUARD(AUDIO_FORMATS);
  let probe;
  try {
    probe = JSON.parse((await run(config.ffprobe, [
      '-v', 'error', ...guard, '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'json', `file:${input}`,
    ], { timeoutMs: 60_000 })).out);
  } catch (error) {
    if (error.code === 'ENOENT') throw error;
    throw new Error('This file is not a kind of audio we can read. Try WAV, FLAC, AIFF, MP3, OGG or M4A.');
  }
  if (!probe.streams?.length) throw new Error('There is no audio in this file.');

  const analyser = waveAnalyser();
  const temp = `${output}.part`;
  try {
    const { err } = await run(config.ffmpeg, [
      '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', ...guard, '-i', `file:${input}`,
      '-map', '0:a:0', '-af', 'ebur128=framelog=quiet', '-ac', '2', '-ar', '44100', '-c:a', 'aac', '-b:a', `${config.bitrate}k`,
      '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', '-f', 'mp4', '-y', `file:${temp}`,
      '-map', '0:a:0', '-ac', '1', '-ar', String(PCM_RATE), '-f', 's16le', 'pipe:1',
    ], { timeoutMs: 3600_000, onData: (d) => analyser.push(d) });
    const { wave, durationMs } = analyser.finish();
    if (!durationMs) throw new Error('There is no audio in this file.');
    await rename(temp, output);
    const match = /Summary:[\s\S]*?I:\s+(-?[\d.]+) LUFS/.exec(err);
    const loudness = match && Number(match[1]) > -69 ? Number(match[1]) : null;
    return { durationMs, loudness, wave };
  } catch (error) {
    await rm(temp, { force: true });
    if (error.stderr !== undefined) {
      throw new Error(error.timedOut ? 'This file took too long to convert.' : 'The audio could not be converted. The file may be damaged.');
    }
    throw error;
  }
}

// Re-encodes a cover or avatar as a square JPEG, which also drops location and camera data.
export async function processImage(config, input, output) {
  const handle = await open(input);
  const head = Buffer.alloc(12);
  await handle.read(head, 0, 12, 0);
  await handle.close();
  let format;
  if (head.readUInt32BE(0) === 0x89504e47) format = 'png_pipe';
  else if (head[0] === 0xff && head[1] === 0xd8) format = 'jpeg_pipe';
  else if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') format = 'webp_pipe';
  else throw new Error('Use a JPEG, PNG or WebP image.');
  const guard = [...INPUT_GUARD(format), '-f', format];
  const temp = `${output}.part`;
  try {
    const { out } = await run(config.ffprobe, ['-v', 'error', ...guard, '-show_entries', 'stream=width,height', '-of', 'json', `file:${input}`], { timeoutMs: 20_000 });
    const { width, height } = JSON.parse(out).streams[0];
    if (!width || width * height > 50_000_000) throw new Error('too large');
    await run(config.ffmpeg, [
      '-hide_banner', '-nostdin', '-loglevel', 'error', ...guard, '-i', `file:${input}`, '-frames:v', '1',
      '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale=800:800", '-pix_fmt', 'yuvj420p', '-q:v', '3',
      '-map_metadata', '-1', '-f', 'mjpeg', '-y', `file:${temp}`,
    ], { timeoutMs: 30_000 });
    await rename(temp, output);
  } catch {
    await rm(temp, { force: true });
    throw new Error('This image could not be read. Try another one, under 50 megapixels.');
  }
}
