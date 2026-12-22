#!/usr/bin/env bun
import { existsSync } from 'node:fs';
import path from 'node:path';
import { sampleWindows } from './lib/windowsProcessMetrics.mjs';
import { processRole, summarizeProcesses } from './lib/processMetrics.mjs';
import { assertPortStopped } from './smoke-tauri-local.mjs';

if (process.platform !== 'win32')
  throw new Error('此检查需要 Windows 开发环境');

const root = path.resolve(import.meta.dir, '..');
const debug = path.resolve(
  root,
  process.env.CARGO_TARGET_DIR || 'src-tauri/target',
  'debug'
);
const vite = 'http://127.0.0.1:1420';
const api = 'http://127.0.0.1:12754';

async function checkRuntime(pid) {
  for (const file of [
    'yesplaymusic-tauri.exe',
    'yesplaymusic-sidecar.exe',
    'renderer/index.html',
  ]) {
    if (!existsSync(path.join(debug, file)))
      throw new Error(
        `开发目录缺少 ${file}，请检查 rustup override 和渲染构建`
      );
  }
  const get = async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`${url} 返回 ${response.status}`);
    return response;
  };
  const home = await (await get(vite)).text();
  if (!home.includes('<div id="app"></div>'))
    throw new Error('Vite 首页缺少 Vue 挂载点');
  for (const base of [api, vite + '/api']) {
    const health = await (await get(base + '/__yesplaymusic/health')).json();
    if (health.service !== 'yesplaymusic-sidecar' || health.protocol !== 1)
      throw new Error('Sidecar 健康检查失败');
  }
  const player = await (await get('http://127.0.0.1:27232/player')).json();
  if (typeof player?.progress !== 'number' || !('currentTrack' in player))
    throw new Error('兼容播放器接口异常');
  const samples = sampleWindows(
    { pid, includePids: [], intervalSeconds: 1 },
    3
  );
  const summaries = summarizeProcesses(samples);
  for (const { command, rssMiB, cpuPercent } of summaries) {
    console.log(
      `[metrics] ${processRole(command)}: ${rssMiB.mean} MiB, CPU ${
        cpuPercent.mean
      }%`
    );
  }
  for (const role of ['host', 'sidecar', 'webview2-renderer']) {
    if (!summaries.some(row => processRole(row.command) === role))
      throw new Error(`未识别到 ${role}`);
  }
}

const dev = Bun.spawn(
  [
    process.execPath,
    'run',
    'dev:tauri',
    '--no-watch',
    '--',
    '--locked',
    '--',
    '--webview-smoke-test',
  ],
  { cwd: root, stdout: 'pipe', stderr: 'inherit' }
);
let output = '';
let checked = false;
let failure;
for await (const text of dev.stdout.pipeThrough(new TextDecoderStream())) {
  process.stdout.write(text);
  output = (output + text).slice(-16_384);
  const ready = output.match(/\[tauri\] ready: pid=(\d+), port=12754/);
  if (!checked && ready && output.includes('[tauri] webview-ready:')) {
    checked = true;
    try {
      await checkRuntime(Number(ready[1]));
    } catch (error) {
      // Allow the smoke host to exit normally and reap its own sidecar.
      failure = error;
    }
  }
}
const code = await dev.exited;
if (failure) throw failure;
if (code !== 0 || !checked || !output.includes('[sidecar] exited: Some(0)')) {
  throw new Error(
    `开发版启动或退出检查失败 (code=${code})，请检查工具链、端口和 Sidecar 路径`
  );
}
await Promise.all([1420, 12_754, 27_232].map(assertPortStopped));
console.log(
  '[dev-smoke] WebView2、Vite、Sidecar、播放器接口、采样和退出检查通过'
);
