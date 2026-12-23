// Run with node scripts/verify-icons.mjs from any working directory.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const ui = new URL('../ui/', import.meta.url);
const read = file => readFileSync(new URL(file, ui), 'utf8');
const registry = read('js/icons.js');
// The Electron app loads browser modules in a CommonJS npm package.
const { icon, setIcon, hydrateIcons } = await import('data:text/javascript,' + encodeURIComponent(registry));
const names = new Set([...registry.matchAll(/^  (\w+): '<[/a-z]/gm)].map(match => match[1]));
assert(names.size > 0);
for (const name of names) {
  const svg = icon(name);
  for (const attr of ['viewBox="0 0 24 24"', 'stroke-width="1.5"', 'stroke-linecap="round"',
    'stroke-linejoin="round"', 'stroke="currentColor"', 'aria-hidden="true"']) {
    assert(svg.includes(attr), name + ' missing ' + attr);
  }
  assert.equal(svg.match(/stroke-width=/g)?.length, 1, name);
  assert(!/#([a-f0-9]{3}){1,2}\b/i.test(svg), name + ' hard-coded color');
}
const files = ['index.html', ...readdirSync(new URL('js/', ui)).filter(f => f.endsWith('.js')).map(f => 'js/' + f)];
for (const file of files) {
  const src = read(file);
  const uses = /(?:data-icon(?:-set)?=|\bicon\(|\bsetIcon\([^,]+,\s*)['"](\w+)['"]/g;
  for (const [, name] of src.matchAll(uses)) assert(names.has(name), file + ': unknown icon ' + name);
  if (file === 'js/rows.js') {
    for (const [, name] of src.matchAll(/\bitem\('([a-zA-Z]+)'/g)) assert(names.has(name), 'unknown row icon ' + name);
  }
}
const node = { dataset: { icon: 'repeat' } };
setIcon(node, 'repeatOne');
hydrateIcons({ querySelectorAll: () => [node] });
assert.equal(node.innerHTML, icon('repeatOne'));
assert.notEqual(icon('wave'), icon('tide'));
assert.match(icon('thumbDown'), /<line /);
console.log('Checked ' + names.size + ' icons and literal references in ' + files.length + ' files.');
