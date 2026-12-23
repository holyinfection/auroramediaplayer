// Builds the Aurora installer and uninstaller.
//
// One payload is packed once and embedded in both executables, so the
// uninstaller can also repair a missing app tree if it is ever needed. The two
// exes are otherwise independent: setup writes, uninstall removes.

import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT = join(ROOT, 'release');
const BUILD = join(HERE, 'build');
const APP = process.env.APP_DIR || join(ROOT, 'release', 'win-unpacked');
const PAYLOAD = join(BUILD, 'payload.zip');
const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const WV2 = join(ROOT, 'vendor', 'wv2');

const version = () => JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const log = (...args) => console.log('[installer]', ...args);

// ---------------------------------------------------------------- zip writer
// A minimal ZIP writer, so packing needs no dependency. Everything is deflated:
// the payload ends up inside an exe, and a smaller payload makes a smaller
// setup.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile()) out.push({ full, rel: full.slice(base.length + 1).replaceAll('\\', '/') });
  }
  return out;
}

async function writeZip(files, target) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    const data = readFileSync(file.full);
    const name = Buffer.from(file.rel, 'utf8');
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);   // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, body);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);

    offset += local.length + name.length + body.length;
  }

  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);

  const stream = createWriteStream(target);
  for (const chunk of [...chunks, centralBuf, end]) stream.write(chunk);
  await new Promise((ok, fail) => {
    stream.on('finish', ok);
    stream.on('error', fail);
    stream.end();
  });
}

// -------------------------------------------------------------------- compile
function compile({ out, sources, resources, target = 'winexe' }) {
  const common = [
    '/nologo',
    `/target:${target}`,
    '/platform:x64',
    '/optimize+',
    '/codepage:65001',
    `/out:${out}`,
    `/win32manifest:${join(HERE, 'setup.manifest')}`,
    `/r:${join(WV2, 'lib', 'net462', 'Microsoft.Web.WebView2.Core.dll')}`,
    `/r:${join(WV2, 'lib', 'net462', 'Microsoft.Web.WebView2.WinForms.dll')}`,
    '/r:System.Windows.Forms.dll',
    '/r:System.Drawing.dll',
    '/r:System.Net.Http.dll',
    '/r:System.IO.Compression.dll',
    '/r:System.IO.Compression.FileSystem.dll',
  ];

  const args = [...common, ...resources, ...sources];
  try {
    execFileSync(CSC, args, { stdio: 'inherit' });
  } catch (error) {
    throw new Error(`csc failed for ${out}`);
  }
}

// ---------------------------------------------------------------- update feed
// `electron-builder --dir` does not write app-update.yml, which electron-updater
// reads to find its feed. Without it every installed copy reports "no such file"
// and never updates. It has to be written before the payload is packed, because
// it ships inside the app.
function writeAppUpdateYml() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const publish = pkg.build && pkg.build.publish;
  if (!publish || publish.provider !== 'github') {
    log('  no github publish config; update feed skipped');
    return null;
  }

  const resources = join(APP, 'resources');
  mkdirSync(resources, { recursive: true });
  writeFileSync(
    join(resources, 'app-update.yml'),
    `provider: github\nowner: ${publish.owner}\nrepo: ${publish.repo}\nupdaterCacheDirName: aurora-updater\n`,
    'utf8',
  );
  return publish;
}

/**
 * The manifest the release serves. electron-updater compares its version to the
 * running app's and downloads the file whose hash it lists, so the entry has to
 * describe the installer that was actually built.
 */
function writeLatestYml(setupExe) {
  const bytes = readFileSync(setupExe);
  const digest = createHash('sha512').update(bytes).digest('base64');
  const name = basename(setupExe);
  const manifest = [
    `version: ${version()}`,
    'files:',
    `  - url: ${name}`,
    `    sha512: ${digest}`,
    `    size: ${bytes.length}`,
    '    isAdminRightsRequired: true',
    `path: ${name}`,
    `sha512: ${digest}`,
    `releaseDate: '${new Date().toISOString()}'`,
    '',
  ].join('\n');
  writeFileSync(join(OUT, 'latest.yml'), manifest, 'utf8');
}

// -------------------------------------------------------------------- stages
async function main() {
  if (!existsSync(APP)) {
    throw new Error(`no unpacked app at ${APP}; run electron-builder --dir first`);
  }

  mkdirSync(OUT, { recursive: true });
  mkdirSync(BUILD, { recursive: true });

  // The Windows build account may lack write access to LocalAppData.
  // Keep the NSIS download in the project unless a cache was explicitly set.
  process.env.ELECTRON_BUILDER_CACHE ||= join(ROOT, 'cache', 'electron-builder');
  mkdirSync(process.env.ELECTRON_BUILDER_CACHE, { recursive: true });

  // --dir skips the NSIS target, including the official UAC helper needed
  // by NsisUpdater. Use the same pinned binary and checksum as electron-builder.
  const require = createRequire(createRequire(import.meta.url).resolve('electron-builder'));
  const { NSIS_PATH, NsisTargetOptions } = require('app-builder-lib/out/targets/nsis/nsisUtil');
  NsisTargetOptions.resolve({});
  const resources = join(APP, 'resources');
  const { readAsarJson } = require('app-builder-lib/out/asar/asar');
  const packed = await readAsarJson(join(resources, 'app.asar'), 'package.json');
  if (packed.version !== version()) {
    throw new Error(`Stale win-unpacked (${packed.version}, expected ${version()}). Run npx electron-builder --win --dir again.`);
  }
  writeAppUpdateYml();
  copyFileSync(join(await NSIS_PATH(), 'elevate.exe'), join(resources, 'elevate.exe'));

  log('packing payload');
  // The payload carries Aurora's own files only.
  //
  // Electron used to be packed in here, and it is 130 MB of a 130.7 MB setup:
  // the installer was almost entirely a runtime that ships free from
  // electron's own release page. The setup now downloads that archive itself,
  // and only these files travel with it:
  //
  //   resources/app.asar          the player
  //   resources/app.asar.unpacked service/, ui/, vendored python packages
  //   resources/app-update.yml    updater config
  //   locales/                    the two languages the app asks for
  //
  // Everything else in win-unpacked is Electron (Aurora.exe, the .dll files,
  // .pak, .dat, v8 snapshots) and comes from the official zip.
  //
  // vendor/wv2 is a build-time dependency of this installer only: the WebView2
  // DLLs it needs are embedded straight into the setup exe with /resource below.
  // The app never loads them, so shipping the whole 52 MB SDK — including three
  // 9.9 MB static .lib archives, a .nupkg and WebView2.h — was dead weight.
  const KEEP = /^resources[\\/](app\.asar|app\.asar\.unpacked|app-update\.yml|elevate\.exe)|^locales[\\/]/i;
  const files = walk(APP).filter((file) => KEEP.test(file.rel)
    && !file.rel.startsWith('resources/app.asar.unpacked/vendor/wv2/'));
  log(`  ${files.length} files`);
  if (!files.some(f => f.rel === 'resources/elevate.exe')) throw new Error('Missing update helper');
  await writeZip(files, PAYLOAD);
  log(`  payload ${(statSync(PAYLOAD).size / 1024 / 1024).toFixed(1)} MB`);

  // Version is generated, so the number in the exe always matches package.json.
  const info = join(BUILD, 'ProgramInfo.cs');
  writeFileSync(
    info,
    `namespace AuroraInstaller { internal static class ProgramInfo { public const string Version = "${version()}"; } }`,
    'utf8',
  );

  const shared = [
    join(HERE, 'Bridge.cs'),
    join(HERE, 'InstallProgress.cs'),
    join(HERE, 'WebAppWindow.cs'),
    join(HERE, 'EmbeddedAssemblies.cs'),
    join(HERE, 'TestDriver.cs'),
    join(HERE, 'UninstallDriver.cs'),
    info,
  ];

  // Embedded so the finished exe is a single file with no loose dependencies.
  // The managed WebView2 assemblies are served from memory; the native loader
  // is unpacked to temp at startup.
  const embedded = [
    `/resource:${join(WV2, 'lib', 'net462', 'Microsoft.Web.WebView2.Core.dll')},Microsoft.Web.WebView2.Core.dll`,
    `/resource:${join(WV2, 'lib', 'net462', 'Microsoft.Web.WebView2.WinForms.dll')},Microsoft.Web.WebView2.WinForms.dll`,
    `/resource:${join(WV2, 'runtimes', 'win-x64', 'native', 'WebView2Loader.dll')},WebView2Loader.dll`,
  ];

  const setupExe = join(OUT, `Aurora-${version()}-setup.exe`);

  // The uninstaller is built first, because setup embeds it and writes it into
  // the install folder. Building it the other way round would embed a stale or
  // missing file.
  const uninstallerExe = join(OUT, 'Uninstall Aurora.exe');
  log('compiling uninstaller');
  compile({
    out: uninstallerExe,
    sources: [
      ...shared,
      join(HERE, 'Uninstaller.cs'),
      join(HERE, 'UninstallEngine.cs'),
    ],
    resources: [
      ...embedded,
      `/resource:${join(HERE, 'ui', 'uninstaller.html')},uninstaller.html`,
    ],
  });

  log('compiling installer');
  compile({
    out: setupExe,
    sources: [
      ...shared,
      join(HERE, 'SetupProgram.cs'),
      join(HERE, 'InstallerWindow.cs'),
      join(HERE, 'InstallWork.cs'),
      join(HERE, 'InstallEngine.cs'),
      join(HERE, 'UninstallEngine.cs'),
      join(HERE, 'SilentWork.cs'),
    ],
    resources: [
      ...embedded,
      `/resource:${join(HERE, 'ui', 'installer.html')},installer.html`,
      `/resource:${join(HERE, 'ui', 'uninstaller.html')},uninstaller.html`,
      // Setup unpacks this into the install folder, so the UninstallString in
      // the registry resolves to a real program.
      `/resource:${uninstallerExe},uninstall-stub.exe`,
      `/resource:${PAYLOAD},payload.zip`,
    ],
  });

  // No DLLs are copied beside the exes: EmbeddedAssemblies carries them.

  // After the installer exists: the manifest hashes the file it serves.
  writeLatestYml(setupExe);

  console.log('');
  log(`installer:   ${setupExe} (${(statSync(setupExe).size / 1024 / 1024).toFixed(1)} MB)`);
  log(`uninstaller: ${uninstallerExe} (${(statSync(uninstallerExe).size / 1024 / 1024).toFixed(1)} MB)`);
}

main().catch((error) => {
  console.error('[installer] failed:', error.message);
  process.exit(1);
});