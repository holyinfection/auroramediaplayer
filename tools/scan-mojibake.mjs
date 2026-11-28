// Detect mojibake: UTF-8 Russian text that was re-read as cp1251 and saved
// again shows up as the tell-tale "Р"/"С" bigrams across every string.
import fs from 'node:fs';
import path from 'node:path';

const roots = ['ui', 'electron', 'service', 'tools'];
const exts = new Set(['.html', '.js', '.css', '.py', '.mjs', '.cjs', '.json']);
const markers = ['Рџ', 'СЂ', 'РІ', 'Рѕ', 'Рµ', 'С‚', 'Р°', 'РЅ', 'Сѓ', 'Рё'];

const found = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'release' || entry.name === 'shots') continue;
      walk(full);
      continue;
    }
    if (!exts.has(path.extname(entry.name))) continue;
    const text = fs.readFileSync(full, 'utf8');
    let hits = 0;
    for (const marker of markers) {
      hits += text.split(marker).length - 1;
    }
    if (hits > 3) found.push({ file: full, hits });
  }
}

for (const root of roots) {
  if (fs.existsSync(root)) walk(root);
}

found.sort((a, b) => b.hits - a.hits);
console.log('files with mojibake:', found.length);
for (const item of found) console.log(String(item.hits).padStart(6), item.file);

// Show the actual nav text in index.html so the damage is unambiguous.
const html = fs.readFileSync('ui/index.html', 'utf8');
const idx = html.indexOf('data-goto="likes"');
if (idx > 0) {
  console.log('\nnav sample:', JSON.stringify(html.slice(idx, idx + 120)));
}