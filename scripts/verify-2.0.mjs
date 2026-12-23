// Minimal acceptance check for Aurora 2.0 (SPEC_01 §5.2).
//
//   pnpm run verify
//
// Exits 0 when every contract holds and 1 with a readable list otherwise.
// Python is taken from AURORA_PYTHON / PYTHON, falling back to `python` on
// PATH; the service modules need `requests` installed for the import check.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = (p) => path.join(root, p);

// `node` for the child checks: prefer whatever launched this script, so the
// check works even when Node itself is not on PATH.
const nodeBin = process.env.AURORA_NODE || process.execPath;
const childEnv = { ...process.env };
childEnv.PATH = `${path.dirname(nodeBin)}${path.delimiter}${childEnv.PATH || ''}`;

const pythonBin = process.env.AURORA_PYTHON || process.env.PYTHON || 'python';
const results = [];
let failed = 0;

function check(name, fn) {
  try {
    const detail = fn();
    results.push(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    failed += 1;
    results.push(`FAIL  ${name} — ${err.message.split('\n')[0]}`);
  }
}

check('package.json has a release version', () => {
  const pkg = JSON.parse(fs.readFileSync(rel('package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error(`version is ${pkg.version}`);
  return pkg.version;
});

check('service/app.py has no cache_cover', () => {
  const src = fs.readFileSync(rel('service/app.py'), 'utf8');
  if (src.includes('cache_cover')) throw new Error('cache_cover still mentioned');
  return 'clean';
});

check('service/media.py has no put_hls / _remux', () => {
  const src = fs.readFileSync(rel('service/media.py'), 'utf8');
  for (const name of ['put_hls', '_remux']) {
    if (src.includes(name)) throw new Error(`${name} still mentioned`);
  }
  return 'clean';
});

check('ui/js/tracks.js is gone', () => {
  if (fs.existsSync(rel('ui/js/tracks.js'))) throw new Error('file still exists');
  return 'absent';
});

const jsFiles = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.js')) jsFiles.push(full);
  }
};
walk(rel('ui/js'));
jsFiles.sort();

check(`node --check on ${jsFiles.length} UI modules`, () => {
  const bad = [];
  for (const file of jsFiles) {
    try {
      execFileSync(nodeBin, ['--check', file], { cwd: root, env: childEnv, stdio: 'pipe' });
    } catch (err) {
      bad.push(`${path.relative(root, file)}: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
    }
  }
  if (bad.length) throw new Error(bad.join(' | '));
  return `${jsFiles.length} files valid`;
});

check('ui/js module imports are acyclic', () => {
  // Relative imports only: every UI module is a sibling in ui/js.
  const graph = new Map();
  for (const file of jsFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const deps = [];
    for (const m of src.matchAll(/^import\s*\{[^}]*\}\s*from\s*['"]\.\/([\w.-]+\.js)['"]/gm)) {
      if (!fs.existsSync(path.join(path.dirname(file), m[1]))) {
        throw new Error(`${path.basename(file)} imports missing ${m[1]}`);
      }
      deps.push(m[1]);
    }
    graph.set(path.basename(file), deps);
  }
  const colour = new Map(); // 1 = on the current path, 2 = fully explored
  const trail = [];
  const visit = (name) => {
    if (colour.get(name) === 2) return;
    if (colour.get(name) === 1) {
      throw new Error(`cycle: ${[...trail.slice(trail.indexOf(name)), name].join(' -> ')}`);
    }
    colour.set(name, 1);
    trail.push(name);
    for (const dep of graph.get(name) || []) visit(dep);
    trail.pop();
    colour.set(name, 2);
  };
  for (const name of graph.keys()) visit(name);
  return `${graph.size} modules, 0 cycles`;
});

let appLines = 0;
check('ui/js/app.js is at most 900 lines', () => {
  const src = fs.readFileSync(rel('ui/js/app.js'), 'utf8');
  appLines = src.split('\n').length;
  if (appLines > 900) throw new Error(`${appLines} lines`);
  return `${appLines} lines`;
});

check('service/app.py and service/media.py import', () => {
  try {
    execFileSync(pythonBin, ['-c', 'import app, media'], {
      cwd: rel('service'),
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      stdio: 'pipe',
    });
  } catch (err) {
    const text = String(err.stderr || err.message).trim().split('\n');
    throw new Error(text[text.length - 1] || 'python import failed');
  }
  return 'import app, media ok';
});

console.log(results.join('\n'));
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
