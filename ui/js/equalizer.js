// equalizer UI: 10 bands, -12..+12 dB, shared between the settings panel
// and the player drawer.

import { BANDS, EQ_PRESETS } from './audio.js';
import { $ } from './dom.js';

const MIN = -12;
const MAX = 12;

function bandMarkup(index, gain) {
  const freq = BANDS[index];
  const label = freq >= 1000 ? `${freq / 1000}k` : String(freq);
  const percent = ((gain - MIN) / (MAX - MIN)) * 100;
  return `
    <div class="eq-band" data-band="${index}">
      <span class="eq-band__value" data-band-value>${gain > 0 ? '+' : ''}${gain.toFixed(1)}</span>
      <div class="eq-band__track">
        <span class="eq-band__rail"></span>
        <span class="eq-band__zero"></span>
        <span class="eq-band__fill" style="--fill:${percent}%"></span>
        <input class="eq-band__input" type="range" min="${MIN}" max="${MAX}" step="0.5"
               value="${gain}" data-band-input aria-label="${freq} Гц" />
      </div>
      <span class="eq-band__freq">${label}</span>
    </div>`;
}

export class EqualizerUI {
  constructor(engine, onChange) {
    this.engine = engine;
    this.onChange = onChange || (() => {});
    this.gains = [...EQ_PRESETS.flat];
    this.containers = [];
  }

  mount(container) {
    if (!container) return;
    container.innerHTML = BANDS.map((_, index) => bandMarkup(index, this.gains[index])).join('');
    this.containers.push(container);
    container.addEventListener('input', (event) => {
      const input = event.target.closest('[data-band-input]');
      if (!input) return;
      const band = input.closest('[data-band]');
      const index = Number(band.dataset.band);
      const value = Number(input.value);
      this.gains[index] = value;
      this.paint(band, value);
      this.engine.setGains(this.gains);
      this.onChange(this.gains);
    });
  }

  paint(band, value) {
    const percent = ((value - MIN) / (MAX - MIN)) * 100;
    band.querySelector('[data-band-value]').textContent = `${value > 0 ? '+' : ''}${value.toFixed(1)}`;
    band.querySelector('.eq-band__fill').style.setProperty('--fill', `${percent}%`);
  }

  setGains(gains) {
    this.gains = gains.slice(0, BANDS.length).map(Number);
    this.containers.forEach((container) => {
      container.querySelectorAll('[data-band]').forEach((band) => {
        const index = Number(band.dataset.band);
        const value = this.gains[index];
        const input = band.querySelector('[data-band-input]');
        if (input) input.value = String(value);
        this.paint(band, value);
      });
    });
    this.engine.setGains(this.gains);
  }

  setPreset(name) {
    const preset = EQ_PRESETS[name] || EQ_PRESETS.flat;
    this.setGains(preset);
    this.onChange(this.gains);
    return name;
  }

  reset() {
    this.setPreset('flat');
  }
}