import { realpathSync } from 'node:fs';
import { windowsProcessTable } from './processMetrics.mjs';

function runPowerShell(command, env) {
  const result = Bun.spawnSync(
    [
      'powershell.exe',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
        command,
    ],
    { env: { ...process.env, ...env } }
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString().trim() || 'Windows 进程采样失败');
  }
  return result.stdout.toString().trim();
}

export function windowsExecutable(pid) {
  const executable = runPowerShell(
    '(Get-Process -Id ([int]$env:YOKAZE_METRICS_PID)).Path',
    { YOKAZE_METRICS_PID: String(pid) }
  );
  if (!executable) throw new Error(`无法解析根进程 ${pid} 的 executable`);
  return realpathSync(executable);
}

// Keep one PowerShell process for the baseline and all intervals. Never pass
// command lines or paths to the sampler, only image names and WebView roles.
const sampleCommand = String.raw`
$roots = $env:YOKAZE_METRICS_PIDS.Split(',') -as [int[]]
$interval = [int]$env:YOKAZE_METRICS_INTERVAL
$clock = [Diagnostics.Stopwatch]::StartNew()
for ($i = 0; $i -le [int]$env:YOKAZE_METRICS_COUNT; $i++) {
  $begin = $clock.ElapsedMilliseconds
  $processes = Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,WorkingSetSize,KernelModeTime,UserModeTime
  $at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $selected = @{}
  foreach ($id in $roots) { $selected[$id] = $true }
  do {
    $previous = $selected.Count
    foreach ($p in $processes) {
      if ($selected[[int]$p.ParentProcessId]) { $selected[[int]$p.ProcessId] = $true }
    }
  } while ($selected.Count -gt $previous)
  $rows = foreach ($p in $processes) {
    if (!$selected[[int]$p.ProcessId]) { continue }
    $name = $p.Name
    if ($name -eq 'msedgewebview2.exe') {
      $webview = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + $p.ProcessId) -Property CommandLine
      if ($webview.CommandLine -match '(?:^|\s)--type=([a-z-]+)') { $name += ' --type=' + $Matches[1] }
    }
    @{
      pid = $p.ProcessId
      ppid = $p.ParentProcessId
      command = $name
      birth = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()
      rssKiB = [long]($p.WorkingSetSize / 1024)
      cpuTicks = $p.KernelModeTime + $p.UserModeTime
    }
  }
  if (!($rows.pid -contains $roots[0])) { throw 'Root process exited' }
  [Console]::WriteLine((ConvertTo-Json -Compress -Depth 4 -InputObject @{at=$at; rows=@($rows)}))
  $delay = $interval - ($clock.ElapsedMilliseconds - $begin)
  if ($delay -gt 0 -and $i -lt [int]$env:YOKAZE_METRICS_COUNT) { Start-Sleep -Milliseconds $delay }
}
`;

export function sampleWindows(options, count) {
  const output = runPowerShell(sampleCommand, {
    YOKAZE_METRICS_PIDS: [options.pid, ...options.includePids].join(','),
    YOKAZE_METRICS_INTERVAL: String(
      Math.max(1, Math.round(options.intervalSeconds * 1000))
    ),
    YOKAZE_METRICS_COUNT: String(count),
  });
  const snapshots = output.split(/\r?\n/).map(line => JSON.parse(line));
  if (snapshots.length !== count + 1) throw new Error('Windows 采样次数不完整');
  return snapshots.slice(1).map((snapshot, i) => ({
    at: new Date(snapshot.at).toISOString(),
    processes: windowsProcessTable(snapshots[i], snapshot),
  }));
}
