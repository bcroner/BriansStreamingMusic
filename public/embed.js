import { api, clock, h, icon } from './ui.js';
import { player } from './player.js';
import { ringCover, waveform } from './wave.js';

const main = document.getElementById('main');
try {
  const { track } = await api('GET', `/api/tracks/${location.pathname.split('/')[2]}${location.search}`);
  document.title = `${track.title} by ${track.user.name}`;
  const button = h('button', { type: 'button', class: 'press', onclick: () => player.press(track) });
  const update = () => { button.replaceChildren(icon(player.playing ? 'pause' : 'play')); button.setAttribute('aria-label', player.playing ? 'Pause' : `Play ${track.title}`); };
  player.addEventListener('change', update);
  update();
  main.append(
    h('div', { class: 'cover' }, track.art ? h('img', { src: track.art, alt: '' }) : ringCover(track)),
    h('div', { class: 'embed-body' },
      h('div', { class: 'embed-head' }, button,
        h('div', { class: 'names' },
          h('a', { class: 'title', href: track.url, target: '_blank', rel: 'noopener' }, track.title),
          h('a', { href: `/${track.user.handle}`, target: '_blank', rel: 'noopener' }, track.user.name)),
        h('span', { class: 'time' }, clock(track.duration))),
      waveform(track)));
} catch (error) {
  main.append(h('p', { class: 'empty' }, error.message));
}
