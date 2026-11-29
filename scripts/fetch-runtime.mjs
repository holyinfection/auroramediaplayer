// Restore the bundled Python and ffmpeg runtimes.
//
// They are ~310 MB, so they do not live in the repository; they travel as a
// release asset. Run this once after cloning, or whenever the asset is
// replaced. It is a no-op when both runtimes are already present.
//
//   node scripts/fetch-runtime.mjs
//
// Set AURORA_RUNTIME_URL to override the download location.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pythonExe = path.join(root, 'runtime', 'python', 'python.exe');
const ffmpegExe = path.join(root, 'runtime', 'ffmpeg', 'ffmpeg.exe');

const DEFAULT_URL =
  'https://github.com/holyinfection/auroramediaplayer/releases/download/runtime/aurora-runtime.7z';

function alreadyThere() {
  return fs.existsSync(pythonExe) && fs.existsSync(ffmpegExe);
}

function download(url, destination) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, (response) => {
      // GitHub redirects release assets to a signed URL.
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        download(response.headers.location, destination).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        reject(new Error(`HTTP ${response.statusCode} for ${url}`));
        return;
      }
      const total = Number(response.headers['content-length'] || 0);
      let seen = 0;
      const file = fs.createWriteStream(destination);
      response.on('data', (chunk) => {
        seen += chunk.length;
        if (total) {
          const percent = Math.round((seen / total) * 100);
          if (percent % 10 === 0) process.stdout.write(`\r  ${percent}%`);
        }
      });
      response.pipe(file);
      file.on('finish', () => {
        file.close();
        process.stdout.write('\r  100%\n');
        resolve();
      });
      file.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(120000, () => request.destroy(new Error('timed out')));
  });
}

async function main() {
  if (alreadyThere()) {
    console.log('runtime already present, nothing to do');
    return;
  }

  const url = process.env.AURORA_RUNTIME_URL || DEFAULT_URL;
  const archive = path.join(os.tmpdir(), 'aurora-runtime.7z');
  console.log(`downloading runtime from ${url}`);
  await download(url, archive);
  console.log(`saved ${(fs.statSync(archive).size / 1048576).toFixed(1)} MB`);

  // 7z is bundled with Windows 11; on older builds the extraction fails and
  // the operator has to unpack the archive into runtime/ by hand.
  const result = spawnSync('tar', ['-xf', archive, '-C', root], { stdio: 'inherit' });
  if (result.status !== 0) {
    console.error('extraction failed; unpack the archive into runtime/ manually');
    process.exit(1);
  }

  if (!alreadyThere()) {
    console.error('archive did not contain runtime/python and runtime/ffmpeg');
    process.exit(1);
  }
  console.log('runtime restored');
}

main().catch((error) => {
  console.error(`failed: ${error.message}`);
  process.exit(1);
});