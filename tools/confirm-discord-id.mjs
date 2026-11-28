// Find exactly where the candidate Discord application id appears in Chrome's
// history, so it can be confirmed as the app the user created.
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dir = path.join(os.tmpdir(), 'aurora-chrome');
const target = process.argv[2] || '1576107539840630934';

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (error) {
  console.log('node:sqlite unavailable:', error.message);
  process.exit(0);
}

const db = new DatabaseSync(path.join(dir, 'History'));
// Chrome stores visit times as a 64-bit value that is too large for a JS
// number, so it is ordered in SQL and never selected.
const rows = db
  .prepare('SELECT url, title, visit_count FROM urls WHERE url LIKE ? ORDER BY last_visit_time DESC LIMIT 30')
  .all(`%${target}%`);
console.log(`rows containing ${target}:`, rows.length);
for (const row of rows) {
  console.log(' -', String(row.url).slice(0, 200), '|', String(row.title || '').slice(0, 60));
}

// Anything on the developer portal at all, regardless of id.
const portal = db
  .prepare("SELECT url, title FROM urls WHERE url LIKE '%developers/applications%' OR url LIKE '%discord.com/developers%' ORDER BY last_visit_time DESC LIMIT 30")
  .all();
console.log('developer portal visits:', portal.length);
for (const row of portal) {
  console.log(' *', String(row.url).slice(0, 200), '|', String(row.title || '').slice(0, 60));
}