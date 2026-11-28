// Prove the repaired file really contains correct Russian, independent of the
// console code page.
import fs from 'node:fs';

const html = fs.readFileSync('ui/index.html', 'utf8');

const checks = [
  ['Моя волна', 'nav wave'],
  ['Мне нравится', 'nav likes'],
  ['Плейлисты', 'nav playlists'],
  ['Настройки', 'nav settings'],
  ['Поиск', 'nav search'],
  ['Новый плейлист', 'new playlist'],
  ['Показывать, что играет, в профиле Discord.', 'discord note'],
];

let ok = 0;
for (const [needle, label] of checks) {
  const present = html.includes(needle);
  console.log(present ? 'OK  ' : 'MISS', label, '->', JSON.stringify(needle));
  if (present) ok += 1;
}

// Any remaining cp1251-mojibake bigram means the repair missed something.
const markers = ['Рџ', 'СЂ', 'РІ', 'Рѕ', 'С‚'];
let bad = 0;
for (const marker of markers) bad += html.split(marker).length - 1;
console.log('\nchecks passed:', ok, '/', checks.length);
console.log('mojibake markers left:', bad);
console.log('BOM present:', html.charCodeAt(0) === 0xfeff);
console.log('bytes:', fs.statSync('ui/index.html').size);