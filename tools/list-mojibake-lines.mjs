// List the lines that still look like mojibake, so each one can be judged.
import fs from 'node:fs';

const html = fs.readFileSync('ui/index.html', 'utf8');
const markers = ['Рџ', 'СЂ', 'РІ', 'Рѕ', 'С‚', 'Рµ', 'Р°', 'РЅ'];

const lines = html.split('\n');
let shown = 0;
for (let i = 0; i < lines.length; i += 1) {
  const line = lines[i];
  let hits = 0;
  for (const marker of markers) hits += line.split(marker).length - 1;
  if (hits >= 1) {
    console.log(`${i + 1}: ${line.trim().slice(0, 190)}`);
    shown += 1;
    if (shown > 30) break;
  }
}
console.log('\nlines flagged:', shown);