import { api, toast } from './ui.js';

const LOUDNESS_TARGET = -16; // LUFS. Louder tracks are turned down to this; quiet ones are left alone.
const stored = (key, fallback) => { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } };
const store = (key, value) => { try { localStorage.setItem(key, value); } catch { /* private window */ } };

class Player extends EventTarget {
  constructor() {
    super();
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.queue = [];
    this.track = null;
    this.level = Number(stored('volume', 1));
    this.even = stored('even', '1') === '1';
    this.pending = 0;
    this.heard = 0;
    this.lastTime = 0;
    for (const name of ['play', 'pause', 'waiting', 'playing']) this.audio.addEventListener(name, () => this.emit('change'));
    this.audio.addEventListener('loadedmetadata', () => { if (this.pending) { this.audio.currentTime = this.pending; this.pending = 0; } });
    this.audio.addEventListener('timeupdate', () => { this.count(); this.emit('time'); });
    this.audio.addEventListener('ended', () => { if (!this.step(1)) this.emit('change'); });
    this.audio.addEventListener('error', () => { if (this.track) { toast(`Couldn't play ${this.track.title}.`); this.emit('change'); } });
    const frame = () => { if (!this.audio.paused) this.emit('time'); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
    if ('mediaSession' in navigator) {
      const on = (name, run) => { try { navigator.mediaSession.setActionHandler(name, run); } catch { /* not supported */ } };
      on('play', () => this.toggle());
      on('pause', () => this.toggle());
      on('nexttrack', () => this.step(1));
      on('previoustrack', () => this.step(-1));
      on('seekto', (e) => this.seek(e.seekTime));
    }
  }
  emit(name) { this.dispatchEvent(new Event(name)); }
  get playing() { return !!this.track && !this.audio.paused && !this.audio.ended; }
  is(track) { return this.track?.id === track.id; }
  positionOf(track) { return this.is(track) ? this.pending || this.audio.currentTime : 0; }
  // A play counts once someone has actually heard 30 seconds, or half of a shorter track.
  count() {
    const step = this.audio.currentTime - this.lastTime;
    this.lastTime = this.audio.currentTime;
    if (step > 0 && step < 2) this.heard += step;
    if (!this.counted && this.track && this.heard >= Math.min(30, this.track.duration / 2000)) {
      this.counted = true;
      api('POST', `/api/tracks/${this.track.id}/play${secretOf(this.track)}`).catch(() => {});
    }
  }
  load(track) {
    this.track = track;
    this.pending = this.heard = this.lastTime = 0;
    this.counted = false;
    this.audio.src = track.stream;
    this.applyVolume();
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({ title: track.title, artist: track.user.name, artwork: track.art ? [{ src: track.art, sizes: '800x800', type: 'image/jpeg' }] : [] });
    }
  }
  start() { this.audio.play().catch((e) => { if (e.name === 'NotAllowedError') toast('Press play to start.'); }); this.emit('change'); }
  playAt(track, seconds, queue) {
    if (!track.stream) return;
    if (!this.is(track)) { this.load(track); this.pending = seconds; } else this.seek(seconds);
    if (queue) this.queue = queue;
    this.start();
  }
  press(track, queue) {
    if (this.is(track)) { this.toggle(); return; }
    this.playAt(track, 0, queue || [track]);
  }
  toggle() { if (!this.track) return; if (this.audio.paused) this.start(); else this.audio.pause(); }
  seek(seconds) {
    const to = Math.min(Math.max(0, seconds), this.track.duration / 1000);
    if (this.audio.readyState) { this.audio.currentTime = to; this.lastTime = to; } else this.pending = to;
    this.emit('time');
  }
  step(by) {
    if (!this.track) return false;
    if (by < 0 && this.audio.currentTime > 3) { this.seek(0); return true; }
    const list = this.queue.filter((t) => t.stream);
    const next = list[list.findIndex((t) => t.id === this.track.id) + by];
    if (!next) return false;
    this.load(next);
    this.start();
    return true;
  }
  applyVolume() {
    const loudness = this.track?.loudness;
    const gain = this.even && loudness ? Math.min(1, 10 ** ((LOUDNESS_TARGET - loudness) / 20)) : 1;
    this.audio.volume = this.level * gain;
  }
  setVolume(level) { this.level = level; store('volume', level); this.applyVolume(); }
  setEven(on) { this.even = on; store('even', on ? '1' : '0'); this.applyVolume(); }
}

export const secretOf = (track) => { const s = /[?&]s=([\w-]+)/.exec(track.url); return s ? `?s=${s[1]}` : ''; };
export const player = new Player();
