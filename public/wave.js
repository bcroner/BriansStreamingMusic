// Draws the waveform. Height is level; the three bands are how much of the sound is
// bass (blue, centre), middle (pink) and treble (yellow, edges) at that moment.
import { h, clock } from './ui.js';
import { player } from './player.js';

const COLORS = ['#ffb400', '#e23d75', '#2536c8']; // painted outside in
const decoded = new Map();

export function decode(wave) {
  if (!decoded.has(wave)) {
    if (decoded.size > 200) decoded.clear();
    decoded.set(wave, Uint8Array.from(atob(wave), (c) => c.charCodeAt(0)));
  }
  return decoded.get(wave);
}

function paint(canvas, data, progress) {
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.round(canvas.clientWidth * ratio);
  const height = Math.round(canvas.clientHeight * ratio);
  if (!width || !height) return;
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
  const c = canvas.getContext('2d');
  c.clearRect(0, 0, width, height);
  const bins = data.length / 4;
  const step = Math.round(2 * ratio);
  const columns = Math.floor(width / step);
  const middle = height / 2;
  for (let x = 0; x < columns; x++) {
    const from = Math.floor(x * bins / columns);
    const to = Math.max(from + 1, Math.floor((x + 1) * bins / columns));
    let level = 0, low = 0, mid = 0;
    for (let b = from; b < to; b++) {
      level = Math.max(level, data[b * 4]); low += data[b * 4 + 1]; mid += data[b * 4 + 2];
    }
    low /= to - from; mid /= to - from;
    const full = Math.max(ratio, (level / 255) * middle);
    c.globalAlpha = (x + 0.5) / columns <= progress ? 1 : 0.34;
    [1, (low + mid) / 255, low / 255].forEach((share, i) => {
      c.fillStyle = COLORS[i];
      if (c.globalAlpha < 1 && i) c.clearRect(x * step, middle - full * share, step, full * share * 2);
      c.fillRect(x * step, middle - full * share, step, full * share * 2);
    });
  }
}

// A seekable waveform that follows the player whenever its track is the one playing.
export function waveform(track, { queue, big = false } = {}) {
  const canvas = h('canvas', { 'aria-hidden': 'true' });
  const data = track.wave ? decode(track.wave) : new Uint8Array(4);
  const box = h('div', {
    class: big ? 'wave wave-big' : 'wave', role: 'slider', tabindex: '0', 'aria-label': `Position in ${track.title}`,
    'aria-valuemin': '0', 'aria-valuemax': String(Math.round(track.duration / 1000)),
  }, canvas);
  let shown = -1;
  const draw = (force) => {
    const seconds = player.positionOf(track);
    const progress = track.duration ? seconds * 1000 / track.duration : 0;
    const column = Math.round(progress * canvas.clientWidth / 2);
    if (!force && column === shown) return;
    shown = column;
    paint(canvas, data, seconds > 0 ? progress : 0);
    box.setAttribute('aria-valuenow', String(Math.round(seconds)));
    box.setAttribute('aria-valuetext', `${clock(seconds * 1000)} of ${clock(track.duration)}`);
  };
  const seek = (seconds) => player.playAt(track, Math.min(Math.max(0, seconds), track.duration / 1000 - 0.1), queue);
  box.addEventListener('click', (e) => {
    const area = canvas.getBoundingClientRect();
    seek((e.clientX - area.left) / area.width * track.duration / 1000);
  });
  box.addEventListener('keydown', (e) => {
    const now = player.positionOf(track);
    const to = { ArrowRight: now + 5, ArrowUp: now + 5, ArrowLeft: now - 5, ArrowDown: now - 5, PageUp: now + 30, PageDown: now - 30, Home: 0, End: track.duration / 1000 - 5 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    seek(to);
  });
  const sizes = new ResizeObserver(() => draw(true));
  sizes.observe(canvas);
  const update = () => {
    if (box.isConnected || !box.wasConnected) { if (box.isConnected) box.wasConnected = true; draw(false); return; }
    player.removeEventListener('time', update);
    player.removeEventListener('change', update);
    sizes.disconnect();
  };
  player.addEventListener('time', update);
  player.addEventListener('change', update);
  return box;
}

// Cover for tracks without artwork: the track's own waveform, bent into a ring.
export function ringCover(track) {
  const canvas = h('canvas', { width: 320, height: 320, 'aria-hidden': 'true' });
  if (!track.wave) return canvas;
  const data = decode(track.wave);
  const c = canvas.getContext('2d');
  const spokes = 100;
  const bins = data.length / 4;
  c.translate(160, 160);
  for (let s = 0; s < spokes; s++) {
    const b = Math.floor(s * bins / spokes) * 4;
    const reach = 8 + data[b] / 255 * 88;
    c.save();
    c.rotate(s / spokes * Math.PI * 2);
    [1, (data[b + 1] + data[b + 2]) / 255, data[b + 1] / 255].forEach((share, i) => {
      c.fillStyle = COLORS[i];
      c.beginPath();
      const inner = 44 / spokes * Math.PI, outer = (44 + reach * share) / spokes * Math.PI;
      c.moveTo(-inner, -44); c.lineTo(inner, -44); c.lineTo(outer, -44 - reach * share); c.lineTo(-outer, -44 - reach * share);
      c.fill();
    });
    c.restore();
  }
  return canvas;
}
