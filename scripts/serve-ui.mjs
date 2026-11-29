// Serve the UI in a browser for live editing.
//
// The renderer is plain files, so a static server is all it needs. The backend
// runs separately (service/app.py); the page finds it through ?api=…, matching
// what the Electron window does with window.__DSH_BOOT__ style injection.
//
//   node scripts/serve-ui.mjs [--port 5175] [--api http://127.0.0.1:8901]
//
// Every request is read from disk, so a change to a file shows up on reload
// without restarting anything.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiRoot = path.resolve(here, '..', 'ui');

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const port = Number(argValue('port', 5175));
const apiBase = argValue('api', 'http://127.0.0.1:8901');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const server = http.createServer((request, response) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  } catch {
    response.writeHead(400).end('bad request');
    return;
  }
  if (pathname === '/' || pathname === '') pathname = '/index.html';

  // Anything outside ui/ is a mistake or an escape attempt; both are refused.
  const target = path.resolve(uiRoot, `.${pathname}`);
  if (!target.startsWith(uiRoot + path.sep) && target !== uiRoot) {
    response.writeHead(403).end('forbidden');
    return;
  }

  let body;
  try {
    body = fs.readFileSync(target);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
    return;
  }

  // index.html is rewritten so the page knows where the backend lives without
  // a manual query string. A query string still wins.
  let type = TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream';
  const headers = {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    // The page and the API sit on different ports during development.
    'Access-Control-Allow-Origin': '*',
  };

  response.writeHead(200, headers).end(body);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`ui      http://127.0.0.1:${port}/?api=${encodeURIComponent(apiBase)}`);
  console.log(`serving ${uiRoot}`);
  console.log(`api     ${apiBase}`);
});