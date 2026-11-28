// Move the rail arrows out of the horizontal scroller.
//
// Inside `.rail__viewport` the arrows are part of the scrolled content, so they
// travel with the cards. They belong to the rail itself and must stay pinned to
// its edges, so the markup is rewritten once here.
const fs = require('node:fs');

const file = 'ui/index.html';
let html = fs.readFileSync(file, 'utf8');
const before = html;

const block = /(<div class="rail__viewport" data-rail-scroll="(\w+)">)([\s\S]*?)(<\/div>\s*<\/section>)/g;

html = html.replace(block, (match, open, name, inner, tail) => {
  const arrowRe = /<button class="rail__arrow[\s\S]*?<\/button>/g;
  const arrows = inner.match(arrowRe) || [];
  if (!arrows.length) return match;

  // Keep only the track inside the scroller.
  let track = inner;
  for (const arrow of arrows) track = track.replace(arrow, '');
  track = track.trim();

  const arrowMarkup = arrows.map((a) => `            ${a.trim()}`).join('\n');
  return `${open}\n              ${track}\n            </div>\n${arrowMarkup}\n          ${tail}`;
});

fs.writeFileSync(file, html, 'utf8');
console.log('changed:', before !== html);
console.log('arrows inside viewport still:', /rail__viewport[^>]*>\s*<div class="rail__track"[\s\S]{0,200}rail__arrow/.test(html));
