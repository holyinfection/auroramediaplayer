// lyrics view: synced lines, word-by-word highlight, auto-scroll.
//
// Real word timings come from enhanced LRC when the source has them. Most
// records only carry a line timestamp, so in that case the words are spread
// evenly across the gap to the next line: the highlight still sweeps the
// line as it is sung instead of jumping once per line.

import { $, escapeHtml } from './dom.js';

// A line shorter than this cannot plausibly be spread word by word.
const MIN_SPREAD = 0.6;
const MAX_SPREAD = 12;
// Most sources only time whole lines, and a line's slot runs until the next
// line begins — pauses included. Spreading the sweep over that whole slot made
// the highlight trail the voice and keep crawling through silence. So the sung
// time is estimated from how much text there is: characters per second, with a
// floor so short lines do not flash past.
const SING_RATE = 11;     // characters per second of sung text
const SING_FLOOR = 1.2;   // seconds a line is never shorter than
const PAUSE_TAIL = 0.15;  // silence kept before the next line may start

// The active line grows by this much (must match .lyric-line.is-active in
// aurora.css). Width fitting reserves room for it, so a line that only just
// fits while inactive cannot overflow once it becomes the current one.
const ACTIVE_SCALE = 1.14;
const BASE_SIZE = 22;     // px, the resting size
// The smallest size a long line is taken to before the horizontal squeeze takes
// over. Below this the text stops being readable, and a squashed-but-readable
// line beats an unreadable one on two rows.
const MIN_SIZE = 11;

function splitWords(text) {
  return String(text || '').split(/(\s+)/).filter((token) => token.length);
}

export class LyricsView {
  constructor() {
    this.body = $('[data-lyrics-body]');
    this.panel = $('[data-lyrics-panel]');
    this.state = $('[data-lyrics-state]');
    this.lines = [];      // [{ start, end, node, words: [{ start, end, node }] }]
    this.activeIndex = -1;
    this._raf = 0;
    this._seconds = 0;
  }

  /** data: { plain } or { lines: [{ time, text, words }] } or null */
  render(data) {
    if (!this.body) return;
    this.lines = [];
    this.activeIndex = -1;
    this.body.innerHTML = '';

    // No lyrics means no lyrics panel at all — the player just shows art
    // and track info, like Yandex Music does.
    if (!data || (!data.plain && !(data.lines && data.lines.length))) {
      if (this.panel) this.panel.hidden = true;
      if (this.state) this.state.textContent = '';
      this.body.classList.remove('is-plain');
      return;
    }
    if (this.panel) this.panel.hidden = false;

    const synced = Array.isArray(data.lines) && data.lines.length > 0;
    if (!synced) {
      if (this.state) this.state.textContent = '';
      // Plain lyrics have no timeline to follow: the body becomes a flex column
      // so the block sits centred in the full height of the lyric column.
      this.body.classList.add('is-plain');
      const block = document.createElement('div');
      block.className = 'lyrics__plain';
      block.textContent = data.plain || '';
      this.body.appendChild(block);
      return;
    }
    this.body.classList.remove('is-plain');

    // Slack above and below so the first and last lines can reach the middle.
    // It lives inside the scroll box as spacers rather than as padding, which
    // would enlarge the box past its column and push the fade mask away.
    this.body.appendChild(this._spacer());
    if (this.state) this.state.textContent = '';

    data.lines.forEach((line, index) => {
      const node = document.createElement('div');
      node.className = 'lyric-line';
      node.dataset.time = String(line.time || 0);

      const next = data.lines[index + 1];
      const start = Number(line.time) || 0;
      const rawEnd = next ? Number(next.time) || 0 : 0;
      const end = rawEnd > start ? Math.min(rawEnd, start + MAX_SPREAD) : start + 4;

      const words = this._wordNodes(line, start, end);
      if (words.length) {
        words.forEach((word) => node.appendChild(word.node));
      } else {
        node.textContent = line.text || '♪';
      }

      this.body.appendChild(node);
      this.lines.push({ start, end, node, words });
    });

    this.body.appendChild(this._spacer());

    // Book the room each line needs for its own growth. This has to run once the
    // lines are laid out, because the row count comes from the real geometry.
    this._fitLines();
    // The column width changes when the window is resized or the lyrics panel
    // opens, which changes how many rows a line takes — and therefore how much
    // room its growth needs.
    if (!this._onResize) {
      this._onResize = () => this._fitLines();
      window.addEventListener('resize', this._onResize);
    }
  }

  /**
   * Give each line room to grow without landing on its neighbours.
   *
   * Line lengths are settled by wrapping, so nothing is resized here. What does
   * need doing is booking vertical space: the active line is grown by a
   * transform, which paints outside its own box. A one-row line grows by a few
   * pixels and nobody notices, but a five-row line grows five times as much and
   * covers the line above and below it.
   *
   * Each line therefore gets padding that already holds the extra height its own
   * growth will need — half above and half below, because the scale is centred.
   * The padding is computed from the row count, which never changes when the
   * line becomes active, so this cannot alter the wrap and cannot shift the
   * words while a track is playing.
   */
  _fitLines() {
    if (!this.body || !this.lines.length) return;
    const scale = ACTIVE_SCALE;
    this.lines.forEach(({ node }) => {
      // A size left over from an older version would make long lines smaller
      // than short ones for no reason.
      if (node.style.fontSize) node.style.fontSize = '';
      if (node.style.getPropertyValue('--fit')) node.style.removeProperty('--fit');

      // Clear the inline padding *before* reading the computed style: otherwise
      // a second call would read the padding this function set last time and add
      // the reserve to it again, growing the line on every resize.
      node.style.paddingTop = '';
      node.style.paddingBottom = '';
      const style = getComputedStyle(node);
      const lineHeight = Number.parseFloat(style.lineHeight);
      if (!Number.isFinite(lineHeight) || lineHeight <= 0) return;

      // The design's own padding, now that only the stylesheet sets it.
      const base = Number.parseFloat(style.paddingTop) || 0;
      const pad = base + (Number.parseFloat(style.paddingBottom) || 0);
      // Rows this line wraps onto, excluding the line's own padding.
      const rows = Math.max(1, Math.round((node.offsetHeight - pad) / lineHeight));
      const textHeight = rows * lineHeight;

      // How much padding each side needs so the grown line stays inside its own
      // space. The painted height is (text + 2p) * scale, so the extra is
      // (text + 2p)(scale - 1), half of it above and half below:
      //
      //     p >= (text + 2p)(scale - 1) / 2
      //     p >= text(scale - 1) / (2(2 - scale))
      //
      // Padding is part of the box that gets scaled, which is why the divisor is
      // not simply 2 — solving it without that feedback leaves the line a couple
      // of pixels short and it still clips the line above.
      const extra = (scale - 1) / (2 * (2 - scale));
      const reserve = Math.max(0, textHeight * extra);
      // Added *on top of* the design's own padding, never instead of it: the
      // reserve for a short line is well under a pixel, and replacing the base
      // with it would pull every line together.
      if (reserve < 0.5) return;
      node.style.paddingTop = `${base + reserve}px`;
      node.style.paddingBottom = `${base + reserve}px`;
    });
  }

  /** Half a screen of empty space, used above and below the words. */
  _spacer() {
    const spacer = document.createElement('div');
    spacer.className = 'lyrics__pad';
    return spacer;
  }

  /**
   * Build the word spans for one line. Uses real timings when present and
   * otherwise distributes the line's duration by character weight, which
   * tracks sung syllables far better than an even split.
   */
  _wordNodes(line, start, end) {
    const source =
      Array.isArray(line.words) && line.words.length
        ? line.words
        : splitWords(line.text).map((text) => ({ time: null, text }));

    if (!source.length) return [];
    const hasTiming = source.some((word) => Number.isFinite(word.time));

    // How long the line is actually sung. With real word timings that is known;
    // without them it is estimated from the text, because the slot to the next
    // line includes any pause and is therefore not the length of the singing.
    const gap = Math.max(0, end - start);
    const chars = String(line.text || '').replace(/\s+/g, '').length;
    const sung = hasTiming
      ? gap
      : Math.min(
          Math.max(MIN_SPREAD, Math.min(MAX_SPREAD, chars / SING_RATE), SING_FLOOR),
          gap,
        );
    // The sweep stops PAUSE_TAIL before the next line at the latest, so the
    // tail of a pause is never painted.
    const sungEnd = hasTiming ? start + sung : Math.min(start + sung, end - PAUSE_TAIL);

    const weights = source.map((word) => Math.max(1, String(word.text).replace(/\s+/g, '').length));
    const total = weights.reduce((sum, value) => sum + value, 0);
    let cursor = start;

    return source.map((word, index) => {
      const isSpace = /^\s+$/.test(word.text);
      const node = document.createElement('span');
      node.className = isSpace ? 'lyric-word lyric-word--space' : 'lyric-word';
      node.textContent = word.text;
      // The glow is a second copy of the word, so the text has to be readable
      // from the DOM as well as from the span's own content.
      node.dataset.text = word.text;

      let wordStart;
      let wordEnd;
      if (hasTiming && Number.isFinite(word.time)) {
        wordStart = word.time;
        const following = source.slice(index + 1).find((item) => Number.isFinite(item.time));
        wordEnd = following ? following.time : start + gap;
      } else {
        wordStart = cursor;
        wordEnd = cursor + (weights[index] / total) * Math.max(0, sungEnd - start);
      }
      cursor = wordEnd;

      return { start: wordStart, end: wordEnd, node, p: -1 };
    });
  }

  /** Highlight by playback position. Cheap enough for a 4 Hz timeupdate. */
  sync(seconds) {
    this._seconds = seconds;
    if (!this.lines.length) return;
    this._apply(seconds);
    // timeupdate fires about four times a second, which visibly steps the
    // word highlight. Follow the audio element on every frame instead.
    if (!this._raf) this._tick();
  }

  _tick() {
    this._raf = requestAnimationFrame(() => {
      const el = window.__audioEl;
      if (el && !el.paused) {
        this._apply(el.currentTime || 0);
        this._tick();
        return;
      }
      this._raf = 0;
    });
  }

  _apply(seconds) {
    let index = -1;
    for (let i = 0; i < this.lines.length; i += 1) {
      if (this.lines[i].start <= seconds + 0.2) index = i;
      else break;
    }
    // Before the first line is sung, the opening line is already the one to
    // read: highlighting nothing makes the whole column look switched off.
    if (index < 0 && seconds >= 0) index = 0;
    if (index < 0) return;
    // render() can replace the line list while a frame is in flight, so the
    // index has to be checked against the current lines, not just trusted.
    const line = this.lines[index];
    if (!line) return;

    if (index !== this.activeIndex) {
      // The line being left is not filled to the end. Finishing the fill here
      // would repaint every word of the previous line in the same frame that
      // the new line lights up, which is what made the switch stutter. The
      // old line just loses its highlight instead: no catch-up, no glow.
      const previous = this.lines[this.activeIndex];
      if (previous) {
        previous.words.forEach((word) => {
          if (word.p !== -1) {
            word.p = -1;
            word.node.style.setProperty('--p', '0%');
          }
        });
      }
      this.activeIndex = index;
      this.lines.forEach((item, i) => {
        item.node.classList.toggle('is-active', i === index);
        item.node.classList.toggle('is-past', i < index);
      });
      this._scrollTo(line.node);
      this._recentreAfterTransition(line.node);
    }

    this._paintWords(line, seconds);
  }

  _paintWords(line, seconds) {
    if (!line.words.length) return;
    line.words.forEach((word) => {
      // --p is how far the playhead has crossed this word, 0..1. The CSS
      // paints a gradient up to that point, so a word fills left to right
      // instead of switching on at once.
      const span = Math.max(0.08, word.end - word.start);
      const raw = (seconds - word.start) / span;
      const progress = raw <= 0 ? 0 : raw >= 1 ? 1 : raw;
      if (word.p !== progress) {
        word.p = progress;
        word.node.style.setProperty('--p', `${(progress * 100).toFixed(1)}%`);
      }
    });
  }

  _scrollTo(node, { instant = false } = {}) {
    const body = this.body;
    if (!body) return;
    // Computed from absolute content coordinates, never from the current
    // scrollTop: a smooth scroll is usually still in flight when the next line
    // takes over, and a delta measured mid-animation lands the line tens of
    // pixels off centre. The body is the offset parent (position: relative), so
    // offsetTop is a stable coordinate inside the scroll box.
    const bodyTop = body.getBoundingClientRect().top;
    const contentCentre = node.offsetTop + node.offsetHeight / 2;
    const targetOffset = window.innerHeight / 2 - bodyTop; // body top -> window middle
    const top = Math.max(0, contentCentre - targetOffset);
    if (instant || this._firstScroll) {
      this._firstScroll = false;
      // 'auto' cancels any smooth scroll already running, which would otherwise
      // keep pulling the line away from where it was just placed.
      body.scrollTo({ top, behavior: 'auto' });
      return;
    }
    body.scrollTo({ top, behavior: 'smooth' });
  }

  /**
   * The active line grows while its neighbours shrink, so the height used for
   * the first scroll is stale by the time the animation ends and the line ends
   * up tens of pixels off centre. Correct it once the transition has settled.
   */
  _recentreAfterTransition(node) {
    clearTimeout(this._recentreTimer);
    this._recentreTimer = setTimeout(() => {
      if (this.lines[this.activeIndex]?.node === node) this._scrollTo(node, { instant: true });
    }, 460);
  }

  /** Re-centre after a layout change, e.g. when the player opens. */
  recentre() {
    if (this.activeIndex < 0) return;
    const line = this.lines[this.activeIndex];
    if (!line) return;
    this._firstScroll = true;
    this._scrollTo(line.node);
  }

  clear() {
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    this.render(null);
  }
}
