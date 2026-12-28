import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FALLBACK_DIRECTORY,
  isBundledWaylandLibrary,
  patchLinuxAppImage,
  WAYLAND_FALLBACK_DIRECTORY,
} from '../scripts/patch-linux-appimage.mjs';
import { UPDATER_BUILD_PLANS } from '../scripts/build-tauri-updater.mjs';
import { verifyUpdaterArtifactSignature } from '../scripts/verify-updater-signature.mjs';

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
const appRunTemplate = readFileSync(
  new URL('../scripts/lib/linuxAppImageAppRun.sh', import.meta.url),
  'utf8'
);
const RUNTIME_PREFIX = new TextEncoder().encode(
  'fake-appimage-runtime-bytes'
);
const SQUASHFS_OFFSET = RUNTIME_PREFIX.length;
const REPACKED_FILESYSTEM = new TextEncoder().encode('repacked-squashfs');
const linuxTest = process.platform === 'linux' ? test : test.skip;

function writeSquashfsSuperblock(bytes: Uint8Array, offset: number) {
  bytes.set(new TextEncoder().encode('hsqs'), offset);
  const view = new DataView(bytes.buffer);
  view.setUint32(offset + 12, 131_072, true);
  view.setUint16(offset + 22, 17, true);
  view.setUint16(offset + 28, 4, true);
}

function fakeAppImage() {
  const bytes = new Uint8Array(SQUASHFS_OFFSET + 32);
  bytes.set(RUNTIME_PREFIX, 0);
  writeSquashfsSuperblock(bytes, SQUASHFS_OFFSET);
  return bytes;
}

function writeFileIn(root: string, relative: string, content = 'x') {
  const absolute = path.join(root, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function writeMinimalExtractedAppDir(extracted: string) {
  writeFileIn(extracted, 'usr/bin/yesplaymusic-tauri');
  writeFileIn(extracted, 'usr/lib/libwayland-client.so.0', 'wayland');
  writeFileIn(extracted, 'usr/lib/libglib-2.0.so.0', 'glib');
  writeFileIn(extracted, 'apprun-hooks/linuxdeploy-plugin-gtk.sh', '#!/bin/sh\n');
}

function writeArchLayoutExtractedAppDir(extracted: string) {
  writeFileIn(extracted, 'usr/bin/yesplaymusic-tauri');
  writeFileIn(extracted, 'usr/lib/webkit2gtk-4.1/WebKitWebProcess');
  writeFileIn(extracted, 'usr/lib64/webkit2gtk-4.1/WebKitNetworkProcess');
  writeFileIn(extracted, 'usr/lib/gio/modules/libgiognutls.so');
  writeFileIn(extracted, 'usr/lib/libwayland-client.so.0', 'wayland');
  writeFileIn(extracted, 'usr/lib/libwayland-egl.so.1', 'wayland');
  writeFileIn(extracted, 'usr/lib/libglib-2.0.so.0', 'glib');
  writeFileIn(
    extracted,
    'usr/lib/libgobject-2.0.so.0.7200.4',
    'gobject'
  );
  writeFileIn(extracted, 'usr/lib/libgstreamer-1.0.so.0', 'gst');
  writeFileIn(extracted, 'usr/lib/libgstapp-1.0.so.0', 'gst');
  writeFileIn(extracted, 'usr/lib/libgtk-3.so.0', 'gtk');
  writeFileIn(extracted, 'usr/lib/libvorbis.so.0', 'vorbis');
  writeFileIn(extracted, 'usr/lib/gstreamer-1.0/libgstapp.so', 'plugin');
  writeFileIn(
    extracted,
    'usr/lib/gstreamer-1.0/gst-plugin-scanner',
    'scanner'
  );
  writeFileIn(
    extracted,
    'apprun-hooks/linuxdeploy-plugin-gtk.sh',
    '#!/bin/sh\n'
  );
  writeFileIn(
    extracted,
    'apprun-hooks/linuxdeploy-plugin-gstreamer.sh',
    '#!/bin/sh\n'
  );
  writeFileIn(extracted, 'AppRun.wrapped', '#!/bin/sh\nexec AppRun.wrapped "$@"\n');
  symlinkSync('AppRun.wrapped', path.join(extracted, 'AppRun'));
}

function parsePrintedEnvironment(output: string) {
  const entries = new Map<string, string>();
  for (const line of output.split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    entries.set(line.slice(0, index), line.slice(index + 1));
  }
  return entries;
}

interface AppRunFixture {
  root: string;
  appdir: string;
  fallback: string;
  waylandFallback: string;
  bin: string;
  fakeGstDir: string;
  glibGood: string;
  glibOld: string;
}

async function createAppRunFixture(): Promise<AppRunFixture> {
  const root = await mkdtemp(path.join(tmpdir(), 'yokaze-apprun-test-'));
  const appdir = path.join(root, 'AppDir');
  const fallback = path.join(appdir, FALLBACK_DIRECTORY);
  const waylandFallback = path.join(appdir, WAYLAND_FALLBACK_DIRECTORY);
  mkdirSync(path.join(appdir, 'apprun-hooks'), { recursive: true });
  mkdirSync(path.join(appdir, 'usr/bin'), { recursive: true });
  mkdirSync(path.join(fallback, 'gstreamer1.0/gstreamer-1.0'), {
    recursive: true,
  });
  mkdirSync(waylandFallback, { recursive: true });
  writeFileIn(appdir, 'apprun-hooks/linuxdeploy-plugin-gtk.sh', '#!/bin/sh\n');
  writeFileIn(
    appdir,
    `${FALLBACK_DIRECTORY}/gstreamer1.0/gstreamer-1.0/gst-plugin-scanner`,
    'scanner'
  );
  const fakeBinary = path.join(appdir, 'usr/bin/yesplaymusic-tauri');
  writeFileSync(
    fakeBinary,
    [
      '#!/bin/sh',
      `printf 'LD_LIBRARY_PATH=%s\\n' "$LD_LIBRARY_PATH"`,
      `printf 'GST_PLUGIN_SYSTEM_PATH_1_0=%s\\n' "$GST_PLUGIN_SYSTEM_PATH_1_0"`,
      `printf 'GST_PLUGIN_SCANNER_1_0=%s\\n' "$GST_PLUGIN_SCANNER_1_0"`,
      `printf 'GST_REGISTRY_REUSE_PLUGIN_SCANNER=%s\\n' "$GST_REGISTRY_REUSE_PLUGIN_SCANNER"`,
      '',
    ].join('\n')
  );
  await chmod(fakeBinary, 0o755);
  const appRun = appRunTemplate
    .replaceAll('__FALLBACK_DIRECTORY__', FALLBACK_DIRECTORY)
    .replaceAll('__WAYLAND_FALLBACK_DIRECTORY__', WAYLAND_FALLBACK_DIRECTORY)
    .replaceAll('__HAS_BUNDLED_GST__', '1')
    .replaceAll('__HAS_BUNDLED_WAYLAND__', '1')
    .replaceAll('__MIN_GLIB_ENCODED__', '7200');
  const appRunPath = path.join(appdir, 'AppRun');
  writeFileSync(appRunPath, appRun);
  await chmod(appRunPath, 0o755);

  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'ldd'), '#!/bin/sh\nexit 0\n');
  await chmod(path.join(bin, 'ldd'), 0o755);
  writeFileSync(
    path.join(bin, 'ldconfig'),
    [
      '#!/bin/sh',
      'echo "libglib-2.0.so.0 (libc6,x86-64) => $FAKE_GLIB_PATH"',
      'if [ "${FAKE_SYSTEM_WAYLAND:-1}" = "1" ]; then',
      '  echo "libwayland-client.so.0 (libc6,x86-64) => /usr/lib/libwayland-client.so.0"',
      '  echo "libwayland-egl.so.1 (libc6,x86-64) => /usr/lib/libwayland-egl.so.1"',
      '  echo "libwayland-cursor.so.0 (libc6,x86-64) => /usr/lib/libwayland-cursor.so.0"',
      'fi',
      '',
    ].join('\n')
  );
  await chmod(path.join(bin, 'ldconfig'), 0o755);
  writeFileSync(
    path.join(bin, 'gst-inspect-1.0'),
    [
      '#!/bin/sh',
      `printf 'LD_LIBRARY_PATH=%s\\n' "$LD_LIBRARY_PATH" >> "$FAKE_GST_LOG"`,
      `printf 'GST_PLUGIN_SYSTEM_PATH_1_0=%s\\n' "$GST_PLUGIN_SYSTEM_PATH_1_0" >> "$FAKE_GST_LOG"`,
      'if [ "$1" = "--print-blacklist" ] && [ "${FAKE_GST_BLACKLIST:-0}" = "1" ]; then',
      '  echo "Blacklisted files:"',
      '  echo "  libgstnice.so"',
      '  echo "Total count: 1 blacklisted files"',
      '  exit 0',
      'fi',
      'if [ "${FAKE_GST_EXIT:-0}" != "0" ]; then',
      '  echo "No such element"',
      '  exit "${FAKE_GST_EXIT}"',
      'fi',
      'echo "Element: $1"',
      '',
    ].join('\n')
  );
  await chmod(path.join(bin, 'gst-inspect-1.0'), 0o755);

  const fakeGstDir = path.join(root, 'system-gstreamer');
  mkdirSync(fakeGstDir, { recursive: true });
  for (const plugin of [
    'libgstapp.so',
    'libgstautodetect.so',
    'libgstaudioconvert.so',
    'libgstaudioresample.so',
    'libgstplayback.so',
    'libgstcoreelements.so',
  ]) {
    writeFileSync(path.join(fakeGstDir, plugin), '');
  }
  const glibGood = path.join(root, 'libglib-2.0.so.0.7200.4');
  const glibOld = path.join(root, 'libglib-2.0.so.0.7000.0');
  writeFileSync(glibGood, '');
  writeFileSync(glibOld, '');

  return {
    root,
    appdir,
    fallback,
    waylandFallback,
    bin,
    fakeGstDir,
    glibGood,
    glibOld,
  };
}

async function runFakeAppRun(
  fixture: AppRunFixture,
  overrides: Record<string, string> = {}
) {
  const gstLog = path.join(fixture.root, 'gst.log');
  await rm(gstLog, { force: true });
  const environment: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${fixture.bin}:${process.env['PATH'] ?? ''}`,
    APPDIR: fixture.appdir,
    YOKAZE_APPIMAGE_DEBUG: '1',
    YOKAZE_APPIMAGE_SYSTEM_GST_DIR: fixture.fakeGstDir,
    FAKE_GLIB_PATH: fixture.glibGood,
    FAKE_SYSTEM_WAYLAND: '1',
    FAKE_GST_EXIT: '0',
    FAKE_GST_LOG: gstLog,
    XDG_CACHE_HOME: path.join(fixture.root, 'cache'),
    LD_LIBRARY_PATH: '',
    ...overrides,
  };
  const result = Bun.spawnSync([path.join(fixture.appdir, 'AppRun')], {
    env: environment,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  return {
    exitCode: result.exitCode,
    stdout,
    stderr,
    env: parsePrintedEnvironment(stdout),
    gstLog: existsSync(gstLog) ? readFileSync(gstLog, 'utf8') : '',
  };
}

test('只匹配打包进来的 libwayland 运行库', () => {
  expect(isBundledWaylandLibrary('libwayland-client.so.0')).toBe(true);
  expect(isBundledWaylandLibrary('libwayland-egl.so.1')).toBe(true);
  expect(isBundledWaylandLibrary('libwayland-server.so')).toBe(true);
  expect(isBundledWaylandLibrary('im-wayland.so')).toBe(false);
  expect(isBundledWaylandLibrary('libgstreamer-1.0.so.0')).toBe(false);
});

// Mock ldd returns POSIX paths; collectLddLibraries parses Linux ldd output only.
linuxTest('把 wayland 单独回退，GLib/GStreamer 依赖移入回退目录并生成系统优先的 AppRun', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yokaze-appimage-patch-'));
  const artifactPath = path.join(root, 'Yokaze_0.14.1_amd64.AppImage');
  const calls: string[][] = [];
  const lddTargets: string[] = [];
  let extractedRoot = '';
  try {
    await writeFile(artifactPath, fakeAppImage());
    await chmod(artifactPath, 0o755);
    const execute = (
      command: string,
      args: string[],
      options?: { cwd?: string; env?: Record<string, string | undefined> }
    ) => {
      calls.push([command, ...args]);
      if (command === artifactPath && args[0] === '--appimage-extract') {
        const cwd = options?.cwd;
        if (!cwd) throw new Error('missing extract cwd');
        const extracted = path.join(cwd, 'squashfs-root');
        extractedRoot = extracted;
        writeArchLayoutExtractedAppDir(extracted);
      } else if (command === 'ldd') {
        const target = args[0] ?? '';
        lddTargets.push(target);
        const libraryPath = options?.env?.['LD_LIBRARY_PATH'] ?? '';
        expect(libraryPath).toContain(path.join(extractedRoot, 'usr/lib'));
        if (target.endsWith('yesplaymusic-tauri')) {
          return [
            `${path.join(extractedRoot, 'usr/lib/libgtk-3.so.0')} (0x0)`,
            `libgstreamer-1.0.so.0 => ${path.join(extractedRoot, 'usr/lib/libgstreamer-1.0.so.0')} (0x0)`,
            'libc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x0)',
          ].join('\n');
        }
        if (target.endsWith('libgstapp.so')) {
          return [
            `libvorbis.so.0 => ${path.join(extractedRoot, 'usr/lib/libvorbis.so.0')} (0x0)`,
            `libgstreamer-1.0.so.0 => ${path.join(extractedRoot, 'usr/lib/libgstreamer-1.0.so.0')} (0x0)`,
          ].join('\n');
        }
        return '';
      } else if (command === 'mksquashfs') {
        const extracted = args[0];
        const output = args[1];
        if (!extracted || !output) throw new Error('missing mksquashfs args');
        const fallback = path.join(extracted, FALLBACK_DIRECTORY);
        const waylandFallback = path.join(
          extracted,
          WAYLAND_FALLBACK_DIRECTORY
        );
        expect(
          readdirSync(path.join(extracted, 'usr/lib')).some(name =>
            String(name).startsWith('libwayland-')
          )
        ).toBe(false);
        expect(
          readdirSync(fallback).some(name =>
            String(name).startsWith('libwayland-')
          )
        ).toBe(false);
        expect(
          statSync(path.join(waylandFallback, 'libwayland-client.so.0')).isFile()
        ).toBe(true);
        expect(
          statSync(path.join(waylandFallback, 'libwayland-egl.so.1')).isFile()
        ).toBe(true);
        expect(statSync(path.join(fallback, 'libglib-2.0.so.0')).isFile()).toBe(
          true
        );
        expect(
          statSync(path.join(fallback, 'libgstreamer-1.0.so.0')).isFile()
        ).toBe(true);
        expect(
          statSync(path.join(fallback, 'libvorbis.so.0')).isFile()
        ).toBe(true);
        expect(
          statSync(path.join(fallback, 'gstreamer-1.0/libgstapp.so')).isFile()
        ).toBe(true);
        expect(
          readFileSync(
            path.join(
              fallback,
              'gstreamer1.0/gstreamer-1.0/gst-plugin-scanner'
            ),
            'utf8'
          )
        ).toBe('scanner');
        expect(
          statSync(path.join(extracted, 'usr/lib/libgtk-3.so.0')).isFile()
        ).toBe(true);
        expect(
          statSync(
            path.join(extracted, 'usr/lib/gio/modules/libgiognutls.so')
          ).isFile()
        ).toBe(true);
        expect(
          statSync(
            path.join(extracted, 'apprun-hooks/linuxdeploy-plugin-gtk.sh')
          ).isFile()
        ).toBe(true);
        expect(
          readdirSync(path.join(extracted, 'apprun-hooks')).includes(
            'linuxdeploy-plugin-gstreamer.sh'
          )
        ).toBe(false);
        expect(existsSync(path.join(extracted, 'AppRun.wrapped'))).toBe(false);
        expect(statSync(path.join(extracted, 'AppRun')).isFile()).toBe(true);
        const appRun = readFileSync(path.join(extracted, 'AppRun'), 'utf8');
        expect(appRun).toContain(`usr/lib/bundled-fallback`);
        expect(appRun).toContain(
          `wayland_fallback_dir="$appdir/${WAYLAND_FALLBACK_DIRECTORY}"`
        );
        expect(appRun).toContain('has_bundled_gst=1');
        expect(appRun).toContain('has_bundled_wayland=1');
        expect(appRun).toContain('min_glib_encoded=7200');
        expect(appRun).toContain('YOKAZE_APPIMAGE_LIBRARY_MODE');
        expect(appRun).toContain('system_libraries_resolve');
        expect(appRun).toContain('system_wayland_usable');
        expect(appRun).toContain('system_gst_usable');
        expect(appRun).toContain(
          'exec "$appdir/usr/bin/yesplaymusic-tauri" "$@"'
        );
        expect(
          statSync(path.join(extracted, 'AppRun')).mode & 0o111
        ).not.toBe(0);
        writeFileSync(output, REPACKED_FILESYSTEM);
      }
      return '';
    };

    const result = await patchLinuxAppImage({
      artifactPath,
      execute,
      mksquashfsPath: 'mksquashfs',
      log: () => {},
    });

    expect(result.offset).toBe(SQUASHFS_OFFSET);
    expect(result.signed).toBe(false);
    expect(result.moved).toContain(
      path.join('usr/lib/libwayland-client.so.0')
    );
    expect(result.moved).toContain(
      path.join('usr/lib/libwayland-egl.so.1')
    );
    expect(result.moved).toContain(path.join('usr/lib/libvorbis.so.0'));
    expect(result.moved).toContain(path.join('usr/lib/gstreamer-1.0'));
    expect(result.moved).not.toContain(path.join('usr/lib/libgtk-3.so.0'));
    expect(
      lddTargets.some(target =>
        target.endsWith(
          path.join('usr/lib/webkit2gtk-4.1', 'WebKitWebProcess')
        )
      )
    ).toBe(true);
    expect(
      lddTargets.some(target =>
        target.endsWith(
          path.join('usr/lib64/webkit2gtk-4.1', 'WebKitNetworkProcess')
        )
      )
    ).toBe(true);
    expect(calls.some(call => call[0] === 'mksquashfs')).toBe(true);
    const mksquashfs = calls.find(call => call[0] === 'mksquashfs');
    expect(mksquashfs).toContain('-comp');
    expect(mksquashfs).toContain('zstd');
    expect(Array.from(await readFile(artifactPath))).toEqual([
      ...RUNTIME_PREFIX,
      ...REPACKED_FILESYSTEM,
    ]);
    expect((await stat(artifactPath)).mode & 0o777).toBe(0o755);
    expect(await readdir(root)).toEqual([path.basename(artifactPath)]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('没有自带冲突库时保持 AppImage 不变', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yokaze-appimage-clean-'));
  const artifactPath = path.join(root, 'Yokaze_0.14.1_amd64.AppImage');
  const original = fakeAppImage();
  let repacked = false;
  try {
    await writeFile(artifactPath, original);
    const result = await patchLinuxAppImage({
      artifactPath,
      execute: (command, args, options) => {
        if (command === artifactPath && args[0] === '--appimage-extract') {
          const cwd = options?.cwd;
          if (!cwd) throw new Error('missing extract cwd');
          writeFileIn(
            path.join(cwd, 'squashfs-root'),
            'usr/lib/libgtk-3.so.0',
            'gtk'
          );
        } else if (command === 'mksquashfs') {
          repacked = true;
        }
        return '';
      },
      mksquashfsPath: 'mksquashfs',
    });
    expect(result.moved).toEqual([]);
    expect(result.signed).toBe(false);
    expect(repacked).toBe(false);
    expect(Array.from(await readFile(artifactPath))).toEqual(
      Array.from(original)
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

linuxTest('修改后的 AppImage 用 updater 私钥重签并通过公钥验签', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yokaze-appimage-sign-'));
  const keyDirectory = await mkdtemp(path.join(tmpdir(), 'yokaze-signer-'));
  const artifactPath = path.join(root, 'Yokaze_0.14.1_amd64.AppImage');
  const keyPath = path.join(keyDirectory, 'test.key');
  try {
    const generated = Bun.spawnSync(
      [
        process.execPath,
        'tauri',
        'signer',
        'generate',
        '-w',
        keyPath,
        '-p',
        'test-password',
        '--ci',
      ],
      {
        cwd: projectRoot,
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    expect(generated.exitCode).toBe(0);
    const privateKey = await readFile(keyPath, 'utf8');
    const publicKey = (await readFile(`${keyPath}.pub`, 'utf8')).trim();
    await writeFile(artifactPath, fakeAppImage());
    await chmod(artifactPath, 0o755);

    const result = await patchLinuxAppImage({
      artifactPath,
      execute: (command, args, options) => {
        if (command === artifactPath && args[0] === '--appimage-extract') {
          const cwd = options?.cwd;
          if (!cwd) throw new Error('missing extract cwd');
          writeMinimalExtractedAppDir(path.join(cwd, 'squashfs-root'));
        } else if (command === 'ldd') {
          return '';
        } else if (command === 'mksquashfs') {
          const output = args[1];
          if (!output) throw new Error('missing mksquashfs output');
          writeFileSync(output, REPACKED_FILESYSTEM);
        }
        return '';
      },
      mksquashfsPath: 'mksquashfs',
      environment: {
        ...process.env,
        TAURI_SIGNING_PRIVATE_KEY: privateKey,
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'test-password',
        TAURI_UPDATER_PUBKEY: publicKey,
      },
      log: () => {},
    });

    expect(result.signed).toBe(true);
    await expect(
      verifyUpdaterArtifactSignature(
        artifactPath,
        `${artifactPath}.sig`,
        publicKey
      )
    ).resolves.toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(keyDirectory, { recursive: true, force: true });
  }
});

linuxTest('AppRun 默认使用系统库，GStreamer 回退不影响宿主 wayland', async () => {
  const fixture = await createAppRunFixture();
  try {
    const system = await runFakeAppRun(fixture);
    expect(system.exitCode).toBe(0);
    expect(system.stderr).toContain(
      '[yokaze-appimage] libraries: system (wayland: system)'
    );
    expect(system.env.get('LD_LIBRARY_PATH')).not.toContain(
      'bundled-fallback'
    );
    expect(system.env.get('GST_PLUGIN_SYSTEM_PATH_1_0')).toBe(
      fixture.fakeGstDir
    );
    expect(system.gstLog).toContain(
      `LD_LIBRARY_PATH=${fixture.appdir}/usr/lib`
    );
    expect(system.gstLog).toContain(
      `GST_PLUGIN_SYSTEM_PATH_1_0=${fixture.fakeGstDir}`
    );

    const gstFallback = await runFakeAppRun(fixture, { FAKE_GST_EXIT: '1' });
    expect(gstFallback.exitCode).toBe(0);
    expect(gstFallback.stderr).toContain(
      '[yokaze-appimage] libraries: bundled fallback (wayland: system)'
    );
    expect(gstFallback.env.get('LD_LIBRARY_PATH')).toStartWith(
      `${fixture.fallback}:`
    );
    expect(gstFallback.env.get('LD_LIBRARY_PATH')).not.toContain(
      fixture.waylandFallback
    );
    expect(gstFallback.env.get('GST_PLUGIN_SYSTEM_PATH_1_0')).toBe(
      path.join(fixture.fallback, 'gstreamer-1.0')
    );
    expect(gstFallback.env.get('GST_PLUGIN_SCANNER_1_0')).toBe(
      path.join(
        fixture.fallback,
        'gstreamer1.0/gstreamer-1.0/gst-plugin-scanner'
      )
    );

    const blacklisted = await runFakeAppRun(fixture, {
      FAKE_GST_BLACKLIST: '1',
    });
    expect(blacklisted.stderr).toContain(
      '[yokaze-appimage] libraries: bundled fallback (wayland: system)'
    );
    expect(blacklisted.env.get('LD_LIBRARY_PATH')).not.toContain(
      fixture.waylandFallback
    );

    const forcedBundled = await runFakeAppRun(fixture, {
      YOKAZE_APPIMAGE_LIBRARY_MODE: 'bundled',
    });
    expect(forcedBundled.stderr).toContain(
      '[yokaze-appimage] libraries: bundled fallback (wayland: system)'
    );
    expect(forcedBundled.env.get('LD_LIBRARY_PATH')).not.toContain(
      fixture.waylandFallback
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

linuxTest('AppRun 在宿主缺少 wayland 或 GLib 时只回退对应库组', async () => {
  const fixture = await createAppRunFixture();
  try {
    const waylandFallback = await runFakeAppRun(fixture, {
      FAKE_SYSTEM_WAYLAND: '0',
    });
    expect(waylandFallback.exitCode).toBe(0);
    expect(waylandFallback.stderr).toContain(
      '[yokaze-appimage] libraries: system (wayland: bundled)'
    );
    expect(waylandFallback.env.get('LD_LIBRARY_PATH')).toStartWith(
      `${fixture.waylandFallback}:`
    );
    expect(waylandFallback.env.get('LD_LIBRARY_PATH')).not.toContain(
      `${fixture.fallback}:`
    );
    expect(waylandFallback.gstLog).toContain(
      `LD_LIBRARY_PATH=${fixture.waylandFallback}:`
    );

    const glibFallback = await runFakeAppRun(fixture, {
      FAKE_GLIB_PATH: fixture.glibOld,
    });
    expect(glibFallback.exitCode).toBe(0);
    expect(glibFallback.stderr).toContain(
      '[yokaze-appimage] libraries: bundled fallback (wayland: system)'
    );
    expect(glibFallback.env.get('LD_LIBRARY_PATH')).toStartWith(
      `${fixture.fallback}:`
    );
    expect(glibFallback.env.get('LD_LIBRARY_PATH')).not.toContain(
      fixture.waylandFallback
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Linux updater 构建结束后执行 AppImage 补丁', () => {
  expect(UPDATER_BUILD_PLANS['linux-x86_64']?.afterBuild).toEqual([
    ['scripts/patch-linux-appimage.mjs'],
  ]);
});
