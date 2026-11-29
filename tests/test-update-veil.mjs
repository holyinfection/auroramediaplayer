// Visual smoke test for the update veil.
//
// The overlay has four states and each one is painted from a status object;
// this drives those states directly so the screenshots do not depend on a real
// release being published. Run with the UI server and the Python service up.

import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5175/?api=' + encodeURIComponent('http://127.0.0.1:8901');

const STATES = [
  ['downloading', 42, ['Обновление', 'Скачиваем новую версию', 'Плеер продолжит играть, пока идёт загрузка.']],
  ['installing', 100, ['Установка', 'Устанавливаем обновление', 'Плеер закроется и вернётся сам — ничего нажимать не нужно.']],
  ['done', 100, ['Готово', 'Обновление установлено', 'Aurora 1.7.0 обновилась до 1.8.0. Можно слушать дальше.']],
];

const browser = await chromium.launch({ args: ['--disable-gpu'] });
const page = await (await browser.newContext({ viewport: { width: 1360, height: 880 } })).newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 160)));

await page.goto(BASE + '#/settings', { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);

for (const [state, percent, copy] of STATES) {
  await page.evaluate(
    ([state_, percent_, copy_]) => {
      const veil = document.querySelector('[data-update-veil]');
      veil.hidden = false;
      veil.dataset.state = state_;
      document.body.classList.add('is-updating');
      document.querySelector('[data-update-cover]').style.setProperty('--update-progress', percent_);
      document.querySelector('[data-update-fill]').style.width = percent_ + '%';
      document.querySelector('[data-update-phase]').textContent = copy_[0];
      document.querySelector('[data-update-title]').textContent = copy_[1];
      document.querySelector('[data-update-sub]').textContent = copy_[2];
      document.querySelector('[data-update-percent]').textContent = state_ === 'installing' ? '' : percent_ + '%';
      document.querySelector('[data-update-size]').textContent = 'версия 1.8.0';
      const mark = veil.querySelector('.updateveil__mark');
      mark.dataset.mark = state_ === 'done' ? 'check' : 'download';
    },
    [state, percent, copy],
  );
  await page.waitForTimeout(550);
  await page.screenshot({ path: `shots/v18/update-${state}.png` });

  const geometry = await page.evaluate(() => {
    const veil = document.querySelector('[data-update-veil]');
    const card = veil.querySelector('.updateveil__card');
    const art = veil.querySelector('.updateveil__art');
    const body = veil.querySelector('.updateveil__body');
    const cardRect = card.getBoundingClientRect();
    const artRect = art.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    return {
      state: veil.dataset.state,
      centred: Math.abs(cardRect.left + cardRect.width / 2 - window.innerWidth / 2) < 2,
      card: [Math.round(cardRect.width), Math.round(cardRect.height)],
      // The gap between the ring and the text column must be the 20px step.
      artToBody: Math.round(bodyRect.left - artRect.right),
      // The ring and the text column should be vertically centred together.
      dyCentre: Math.round(
        artRect.top + artRect.height / 2 - (bodyRect.top + bodyRect.height / 2),
      ),
      arcOffset: getComputedStyle(veil.querySelector('.updateveil__ring .arc')).strokeDashoffset,
      hasMark: !!veil.querySelector('.updateveil__mark svg'),
    };
  });
  console.log(state, JSON.stringify(geometry));
}

console.log('page errors:', errors.length ? errors : 'none');
await browser.close();