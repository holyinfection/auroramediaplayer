// Read Chrome's history for any Discord developer-portal visit, which is where
// the Application ID would have been on screen.
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dir = path.join(os.tmpdir(), 'aurora-chrome');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (error) {
  console.log('node:sqlite unavailable:', error.message);
  process.exit(0);
}

const db = new DatabaseSync(path.join(dir, 'History'));
const rows = db
  .prepare("SELECT url, title, visit_count FROM urls WHERE url LIKE '%discord%' ORDER BY last_visit_time DESC LIMIT 60")
  .all();
console.log('discord urls:', rows.length);
for (const row of rows) {
  console.log(' -', String(row.url).slice(0, 160), '|', String(row.title || '').slice(0, 70));
}

const ids = new Set();
for (const row of rows) {
  for (const match of String(row.url).matchAll(/(\d{17,20})/g)) ids.add(match[1]);
}
console.log('ids found in urls:', [...ids].join(', ') || 'none');