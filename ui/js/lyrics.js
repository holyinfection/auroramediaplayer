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
      return;
    }
    if (this.panel) this.panel.hidden = false;

    const synced = Array.isArray(data.lines) && data.lines.length > 0;
    if (!synced) {
      if (this.state) this.state.textContent = '';
      const block = document.createElement('div');
      block.className = 'lyrics__plain';
      block.textContent = data.plain || '';
      this.body.appendChild(block);
      return;
    }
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

    const weights = source.map((word) => Math.max(1, String(word.text).replace(/\s+/g, '').length));
    const total = weights.reduce((sum, value) => sum + value, 0);
    const span = Math.max(MIN_SPREAD, end - start);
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
        wordEnd = following ? following.time : start + span;
      } else {
        wordStart = cursor;
        wordEnd = cursor + (weights[index] / total) * span;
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
      // The line being left is finished: without this its last word keeps the
      // progress it happened to have when the next line took over, so a line
      // visibly ends before its fill completes.
      const previous = this.lines[this.activeIndex];
      if (previous) {
        previous.words.forEach((word) => {
          if (word.p !== 1) {
            word.p = 1;
            word.node.style.setProperty('--p', '100%');
          }
        });
      }
      this.activeIndex = index;
      this.lines.forEach((item, i) => {
        item.node.classList.toggle('is-active', i === index);
        item.node.classList.toggle('is-past', i < index);
      });
      this._scrollTo(line.node);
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

  _scrollTo(node) {
    const body = this.body;
    if (!body) return;
    // The active line is held in the middle of the column, not just scrolled
    // into view. Instant on the first paint (an animated jump from the top
    // looks broken when the player opens), smooth afterwards.
    const target = node.offsetTop - body.clientHeight / 2 + node.offsetHeight / 2;
    const top = Math.max(0, target);
    if (this._firstScroll) {
      this._firstScroll = false;
      body.scrollTop = top;
      return;
    }
    body.scrollTo({ top, behavior: 'smooth' });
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
