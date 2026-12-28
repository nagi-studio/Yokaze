#!/usr/bin/env bun
// The AppImage bundles wayland, GLib and GStreamer from the build host. Using
// those copies on newer hosts breaks EGL (Mesa 26 needs a newer wayland) and
// leaves GStreamer without matching plugins. Keep the bundled copies as
// fallbacks, but make AppRun prefer the host libraries and probe wayland and
// GStreamer independently. Re-sign the modified AppImage when the updater
// private key is present because patching changes the bytes after Tauri signed
// the original artifact.
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSquashfsOffset } from './read-updater-artifact-version.mjs';
import { verifyUpdaterArtifactSignature } from './verify-updater-signature.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
const appRunTemplate = fileURLToPath(
  new URL('./lib/linuxAppImageAppRun.sh', import.meta.url)
);

const LINUX_TARGET_TRIPLE = 'x86_64-unknown-linux-gnu';
export const FALLBACK_DIRECTORY = 'usr/lib/bundled-fallback';
export const WAYLAND_FALLBACK_DIRECTORY = 'usr/lib/bundled-fallback-wayland';
const LIBRARY_DIRECTORY_CANDIDATES = [
  'usr/lib',
  'usr/lib/x86_64-linux-gnu',
  'usr/lib64',
  'usr/lib/aarch64-linux-gnu',
];
const GST_PLUGIN_DIRECTORY_NAMES = ['gstreamer-1.0', 'gstreamer1.0'];
const MODULE_DIRECTORY_NAMES = ['gtk-3.0', 'gdk-pixbuf-2.0', 'gio'];
const WEBKIT_EXECUTABLES = [
  'WebKitWebProcess',
  'WebKitNetworkProcess',
  'injected-bundle/libwebkit2gtkinjectedbundle.so',
];
const CORE_LIBRARY_PATTERNS = [
  /^libgst.*\.so(?:\..*)?$/,
  /^libglib-2\.0\.so(?:\..*)?$/,
  /^libgobject-2\.0\.so(?:\..*)?$/,
  /^libgio-2\.0\.so(?:\..*)?$/,
  /^libgmodule-2\.0\.so(?:\..*)?$/,
  /^libblkid\.so(?:\..*)?$/,
  /^libbz2\.so(?:\..*)?$/,
  /^libdw\.so(?:\..*)?$/,
  /^libelf\.so(?:\..*)?$/,
  /^libffi\.so(?:\..*)?$/,
  /^liblzma\.so(?:\..*)?$/,
  /^libmount\.so(?:\..*)?$/,
  /^libpcre2-8\.so(?:\..*)?$/,
  /^libsystemd\.so(?:\..*)?$/,
  /^libunwind\.so(?:\..*)?$/,
  /^libzstd\.so(?:\..*)?$/,
];

export function isBundledWaylandLibrary(name) {
  return /^libwayland-.*\.so(?:\..*)?$/.test(name);
}

function isBundledFallbackLibrary(name) {
  return CORE_LIBRARY_PATTERNS.some(pattern => pattern.test(name));
}

export function resolveLinuxAppImage({
  root = projectRoot,
  targetTriple = LINUX_TARGET_TRIPLE,
} = {}) {
  const directory = path.join(
    root,
    'src-tauri',
    'target',
    targetTriple,
    'release',
    'bundle',
    'appimage'
  );
  const matches = readdirSync(directory)
    .filter(name => name.endsWith('.AppImage'))
    .sort();
  if (matches.length !== 1) {
    throw new Error(
      `Expected one AppImage in ${directory}, found ${matches.length}`
    );
  }
  return path.join(directory, matches[0]);
}

function defaultExecute(command, args, options = {}) {
  const result = Bun.spawnSync([command, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr || '').trim();
    throw new Error(
      `${command} failed with exit code ${result.exitCode}${
        stderr ? `: ${stderr}` : ''
      }`
    );
  }
  return new TextDecoder().decode(result.stdout || '');
}

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function collectFiles(directory, predicate) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(entryPath, predicate)));
    } else if (predicate(entry.name)) {
      files.push(entryPath);
    }
  }
  return files;
}

async function discoverLibraryDirectories(extractedDirectory) {
  const seen = new Set();
  const directories = [];
  for (const relative of LIBRARY_DIRECTORY_CANDIDATES) {
    const absolute = path.join(extractedDirectory, relative);
    if (!(await pathExists(absolute))) continue;
    let resolved;
    try {
      resolved = await realpath(absolute);
    } catch {
      continue;
    }
    const info = await stat(resolved);
    if (!info.isDirectory() || seen.has(resolved)) continue;
    seen.add(resolved);
    directories.push({ relative, absolute, resolved });
  }
  return directories;
}

async function discoverGstPluginDirectories(
  extractedDirectory,
  libraryDirectories
) {
  const seen = new Set();
  const directories = [];
  for (const directory of libraryDirectories) {
    for (const name of GST_PLUGIN_DIRECTORY_NAMES) {
      const absolute = path.join(directory.absolute, name);
      if (!(await pathExists(absolute))) continue;
      const resolved = await realpath(absolute).catch(() => absolute);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      directories.push({
        relative: path.join(directory.relative, name),
        absolute,
      });
    }
  }
  return directories;
}

async function discoverModuleDirectories(
  libraryDirectories
) {
  const directories = [];
  for (const directory of libraryDirectories) {
    for (const name of MODULE_DIRECTORY_NAMES) {
      const absolute = path.join(directory.absolute, name);
      if (await pathExists(absolute)) directories.push(absolute);
    }
  }
  return directories;
}

async function discoverCoreExecutables(
  extractedDirectory,
  libraryDirectories
) {
  const targets = [];
  const seen = new Set();
  const main = path.join(extractedDirectory, 'usr/bin/yesplaymusic-tauri');
  if (await pathExists(main)) {
    targets.push(main);
    seen.add(await realpath(main).catch(() => main));
  }
  for (const directory of libraryDirectories) {
    const webkitDirectory = path.join(
      directory.absolute,
      'webkit2gtk-4.1'
    );
    for (const executable of WEBKIT_EXECUTABLES) {
      const candidate = path.join(webkitDirectory, executable);
      if (!(await pathExists(candidate))) continue;
      const resolved = await realpath(candidate).catch(() => candidate);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      targets.push(candidate);
    }
  }
  return targets;
}

async function collectLddLibraries(
  execute,
  extractedDirectory,
  libraryDirectories,
  targets
) {
  const libraryPath = libraryDirectories
    .map(directory => directory.absolute)
    .join(path.delimiter);
  const prefix = `${extractedDirectory}${path.sep}`;
  const libraries = new Set();
  for (const target of targets) {
    let output;
    try {
      output = execute('ldd', [target], {
        env: { LD_LIBRARY_PATH: libraryPath },
      });
    } catch {
      continue;
    }
    if (typeof output !== 'string') continue;
    for (const line of output.split('\n')) {
      const match = line.match(/=>\s+(\/\S+)/) || line.match(/^\s*(\/\S+)\s+\(0x/);
      if (!match) continue;
      const resolved = match[1];
      if (resolved.startsWith(prefix)) {
        libraries.add(path.basename(resolved));
      }
    }
  }
  return libraries;
}

function bundledGlibEncodedVersion(libraryNames) {
  let encoded = 0;
  for (const name of libraryNames) {
    const match = name.match(
      /^lib(?:glib|gobject|gio)-2\.0\.so\.0\.(\d+)\.\d+$/
    );
    if (match) encoded = Math.max(encoded, Number(match[1]));
  }
  return encoded;
}

async function copyExecutable(source, target) {
  if (path.resolve(source) === path.resolve(target)) return;
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, target);
  await chmod(target, 0o755);
}

async function firstExisting(paths) {
  for (const candidate of paths) {
    if (await pathExists(candidate)) return candidate;
  }
  return '';
}

async function installFallbackGstHelpers(fallbackDirectory) {
  // Prefer helpers moved with the bundled GStreamer tree: Ubuntu puts them
  // under gstreamer1.0/gstreamer-1.0, while some hosts copy them next to the
  // plugins. Copying from the build host is only a last resort for a plugin
  // script that omitted helpers entirely.
  const helperDirectory = path.join(
    fallbackDirectory,
    'gstreamer1.0',
    'gstreamer-1.0'
  );
  const bundledScanner = await firstExisting([
    path.join(helperDirectory, 'gst-plugin-scanner'),
    path.join(fallbackDirectory, 'gstreamer-1.0', 'gst-plugin-scanner'),
  ]);
  const hostScannerCandidates = [
    '/usr/lib/x86_64-linux-gnu/gstreamer1.0/gstreamer-1.0/gst-plugin-scanner',
    '/usr/lib/gstreamer1.0/gstreamer-1.0/gst-plugin-scanner',
    '/usr/lib/gstreamer-1.0/gst-plugin-scanner',
    '/usr/lib64/gstreamer-1.0/gst-plugin-scanner',
  ];
  const hostScanner = bundledScanner
    ? ''
    : await firstExisting(hostScannerCandidates);
  const scannerSource = bundledScanner || hostScanner;
  if (scannerSource) {
    await copyExecutable(
      scannerSource,
      path.join(helperDirectory, 'gst-plugin-scanner')
    );
  }

  const bundledPtpHelper = await firstExisting([
    path.join(helperDirectory, 'gst-ptp-helper'),
    path.join(fallbackDirectory, 'gstreamer-1.0', 'gst-ptp-helper'),
  ]);
  const hostPtpHelper = hostScanner
    ? await firstExisting([
        path.join(path.dirname(hostScanner), 'gst-ptp-helper'),
      ])
    : '';
  const ptpSource = bundledPtpHelper || hostPtpHelper;
  if (ptpSource) {
    await copyExecutable(
      ptpSource,
      path.join(helperDirectory, 'gst-ptp-helper')
    );
  }
}

async function writeAppImage(outputPath, prefix, filesystemPath, mode) {
  const output = await open(outputPath, 'w', mode);
  try {
    await output.write(prefix, 0, prefix.length, 0);
    let position = prefix.length;
    const input = await open(filesystemPath, 'r');
    try {
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      while (true) {
        const { bytesRead } = await input.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        const { bytesWritten } = await output.write(
          chunk,
          0,
          bytesRead,
          position
        );
        if (bytesWritten !== bytesRead) {
          throw new Error('Short write while assembling patched AppImage');
        }
        position += bytesWritten;
      }
    } finally {
      await input.close();
    }
  } finally {
    await output.close();
  }
  await chmod(outputPath, mode);
}

async function resolveMksquashfs(execute, workDirectory) {
  if (process.env.MKSQUASHFS) return process.env.MKSQUASHFS;
  if (Bun.which('mksquashfs')) return 'mksquashfs';
  const cacheRoot =
    process.env.XDG_CACHE_HOME ?? path.join(homedir(), '.cache');
  const plugin = path.join(
    cacheRoot,
    'tauri',
    'linuxdeploy-plugin-appimage.AppImage'
  );
  if (await pathExists(plugin)) {
    const extractDirectory = path.join(workDirectory, 'appimage-plugin');
    await mkdir(extractDirectory, { recursive: true });
    try {
      execute(plugin, ['--appimage-extract'], { cwd: extractDirectory });
      const candidate = path.join(
        extractDirectory,
        'squashfs-root',
        'appimagetool-prefix',
        'usr',
        'bin',
        'mksquashfs'
      );
      if (await pathExists(candidate)) return candidate;
    } catch {
      // Fall through to the explicit error below.
    }
  }
  throw new Error(
    'mksquashfs not found; install squashfs-tools or set MKSQUASHFS'
  );
}

function hasSigningKey(environment) {
  return Boolean(
    environment.TAURI_SIGNING_PRIVATE_KEY?.trim() ||
      environment.TAURI_SIGNING_PRIVATE_KEY_PATH?.trim()
  );
}

function signArtifact(artifactPath, environment) {
  const result = Bun.spawnSync(
    [process.execPath, 'tauri', 'signer', 'sign', artifactPath],
    {
      cwd: projectRoot,
      env: environment,
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr || '').trim();
    throw new Error(
      `tauri signer sign failed with exit code ${result.exitCode}${
        stderr ? `: ${stderr}` : ''
      }`
    );
  }
}

async function resignPatchedArtifact(artifactPath, environment, log) {
  const signaturePath = `${artifactPath}.sig`;
  await rm(signaturePath, { force: true });
  signArtifact(artifactPath, environment);
  const signature = await stat(signaturePath).catch(() => null);
  if (!signature?.isFile() || signature.size === 0) {
    throw new Error(`Updater signature was not created: ${signaturePath}`);
  }
  const publicKey = environment.TAURI_UPDATER_PUBKEY?.trim();
  if (publicKey) {
    await verifyUpdaterArtifactSignature(
      artifactPath,
      signaturePath,
      publicKey
    );
  }
  log(`[appimage] re-signed ${path.basename(artifactPath)}`);
}

export async function patchLinuxAppImage({
  artifactPath = resolveLinuxAppImage(),
  execute = defaultExecute,
  mksquashfsPath,
  environment = process.env,
  log = () => {},
} = {}) {
  const absoluteArtifactPath = path.resolve(artifactPath);
  const original = await readFile(absoluteArtifactPath);
  const offset = findSquashfsOffset(original);
  const { mode } = await stat(absoluteArtifactPath);
  const workDirectory = await mkdtemp(
    path.join(tmpdir(), 'yokaze-appimage-patch-')
  );
  const extractedDirectory = path.join(workDirectory, 'squashfs-root');
  const filesystemPath = path.join(workDirectory, 'filesystem.squashfs');
  const patchedPath = path.join(
    path.dirname(artifactPath),
    `.${path.basename(artifactPath)}.${process.pid}.tmp`
  );
  try {
    execute(absoluteArtifactPath, ['--appimage-extract'], {
      cwd: workDirectory,
    });

    const libraryDirectories = await discoverLibraryDirectories(
      extractedDirectory
    );
    const gstPluginDirectories = await discoverGstPluginDirectories(
      extractedDirectory,
      libraryDirectories
    );
    const moduleDirectories = await discoverModuleDirectories(
      libraryDirectories
    );
    const coreTargets = await discoverCoreExecutables(
      extractedDirectory,
      libraryDirectories
    );
    for (const directory of moduleDirectories) {
      coreTargets.push(
        ...(await collectFiles(directory, name => name.endsWith('.so')))
      );
    }
    const gstTargets = [];
    for (const directory of gstPluginDirectories) {
      gstTargets.push(
        ...(await collectFiles(
          directory.absolute,
          name =>
            name.endsWith('.so') ||
            name === 'gst-plugin-scanner' ||
            name === 'gst-ptp-helper'
        ))
      );
    }
    const keepLibraries = await collectLddLibraries(
      execute,
      extractedDirectory,
      libraryDirectories,
      coreTargets
    );
    const gstLibraries = await collectLddLibraries(
      execute,
      extractedDirectory,
      libraryDirectories,
      gstTargets
    );

    const fallbackDirectory = path.join(
      extractedDirectory,
      FALLBACK_DIRECTORY
    );
    const waylandFallbackDirectory = path.join(
      extractedDirectory,
      WAYLAND_FALLBACK_DIRECTORY
    );
    const moved = [];
    const movedLibraryNames = [];
    const movedWaylandNames = [];
    for (const directory of libraryDirectories) {
      let entries;
      try {
        entries = await readdir(directory.absolute, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) continue;
        const name = entry.name;
        const source = path.join(directory.absolute, name);
        if (isBundledWaylandLibrary(name)) {
          await mkdir(waylandFallbackDirectory, { recursive: true });
          await rename(source, path.join(waylandFallbackDirectory, name));
          movedWaylandNames.push(name);
          moved.push(path.join(directory.relative, name));
          continue;
        }
        const shouldMove =
          isBundledFallbackLibrary(name) ||
          (gstLibraries.has(name) && !keepLibraries.has(name));
        if (!shouldMove) continue;
        await mkdir(fallbackDirectory, { recursive: true });
        await rename(source, path.join(fallbackDirectory, name));
        movedLibraryNames.push(name);
        moved.push(path.join(directory.relative, name));
      }
    }
    for (const directory of gstPluginDirectories) {
      await mkdir(fallbackDirectory, { recursive: true });
      const destination = path.join(
        fallbackDirectory,
        path.basename(directory.relative)
      );
      if (await pathExists(destination)) {
        throw new Error(
          `Multiple GStreamer plugin directories map to ${destination}`
        );
      }
      await rename(directory.absolute, destination);
      moved.push(directory.relative);
    }

    if (moved.length === 0) {
      return { offset, moved: [], signed: false };
    }

    const hasBundledGst =
      movedLibraryNames.some(name => name.startsWith('libgst')) ||
      gstPluginDirectories.length > 0;
    const hasBundledWayland = movedWaylandNames.length > 0;
    if (hasBundledGst) {
      await installFallbackGstHelpers(fallbackDirectory);
    }
    const minGlibEncoded = bundledGlibEncodedVersion(movedLibraryNames);
    const appRun = (await readFile(appRunTemplate, 'utf8'))
      .replaceAll('__FALLBACK_DIRECTORY__', FALLBACK_DIRECTORY)
      .replaceAll(
        '__WAYLAND_FALLBACK_DIRECTORY__',
        WAYLAND_FALLBACK_DIRECTORY
      )
      .replaceAll('__HAS_BUNDLED_GST__', hasBundledGst ? '1' : '0')
      .replaceAll(
        '__HAS_BUNDLED_WAYLAND__',
        hasBundledWayland ? '1' : '0'
      )
      .replaceAll('__MIN_GLIB_ENCODED__', String(minGlibEncoded));
    const appRunPath = path.join(extractedDirectory, 'AppRun');
    await rm(appRunPath, { force: true });
    await writeFile(appRunPath, appRun, { mode: 0o755 });
    await chmod(appRunPath, 0o755);
    await rm(path.join(extractedDirectory, 'AppRun.wrapped'), {
      force: true,
    });
    await rm(
      path.join(
        extractedDirectory,
        'apprun-hooks',
        'linuxdeploy-plugin-gstreamer.sh'
      ),
      { force: true }
    );

    const mksquashfs =
      mksquashfsPath ??
      (await resolveMksquashfs(execute, workDirectory));
    execute(mksquashfs, [
      extractedDirectory,
      filesystemPath,
      '-noappend',
      '-comp',
      'zstd',
      '-all-root',
      '-no-xattrs',
    ]);
    const prefix = original.subarray(0, offset);
    await writeAppImage(patchedPath, prefix, filesystemPath, mode & 0o777);
    await rename(patchedPath, absoluteArtifactPath);
    log(
      `[appimage] bundled fallback libraries: ${moved.sort().join(', ')}`
    );
    let signed = false;
    const signaturePath = `${absoluteArtifactPath}.sig`;
    if (hasSigningKey(environment)) {
      await resignPatchedArtifact(absoluteArtifactPath, environment, log);
      signed = true;
    } else {
      await rm(signaturePath, { force: true });
    }
    return { offset, moved: moved.sort(), signed };
  } finally {
    await rm(patchedPath, { force: true });
    await rm(workDirectory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const artifactPath = process.argv[2];
    const result = await patchLinuxAppImage({
      ...(artifactPath ? { artifactPath } : {}),
      log: console.log,
    });
    if (result.moved.length === 0) {
      console.log(
        '[appimage] no bundled wayland/GLib/GStreamer libraries found; artifact left unchanged'
      );
    }
  } catch (error) {
    console.error(`[appimage] ${error.message}`);
    process.exit(1);
  }
}
