#requires -Version 5.1
<#
  DSH Restart Guard - the external supervisor for the one-click Desktop client restart.

  It is a per-user PowerShell process started by the scheduled task named in config.json
  (through guard\start-guard.vbs, so it is never a child of the client). It owns every destructive
  step: record the old process identity, back up the viewed session file, close/kill the old
  client, check the session tail, and relaunch the client through the "DSH Restart Client"
  scheduled task. Two failed starts inside one minute open a circuit breaker and put the plugin
  bundle in quarantine before one last safe-mode launch.

  Only loopback connections are accepted, and only with the 64-hex guard token from
  <StateDir>\guard\token.txt. Requests carrying Origin or any X-Forwarded-* header are refused;
  so are non-POST methods for /restart and unknown paths. Every request gets a guard log line.

  This script is intentionally ASCII-only: Windows PowerShell 5.1 reads BOM-less scripts as ANSI.
#>
[CmdletBinding()]
param(
  [string]$ConfigPath = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$script:StateDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if ([string]::IsNullOrWhiteSpace($ConfigPath)) { $ConfigPath = Join-Path $script:StateDir 'config.json' }
if (-not (Test-Path -LiteralPath $ConfigPath)) { throw ('guard config not found: ' + $ConfigPath) }
$guardConfig = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($ConfigPath))

# ---------------------------------------------------------------- paths and constants
$script:GuardDir = Join-Path $script:StateDir 'guard'
$script:BackupRoot = Join-Path $script:StateDir 'backup'
$script:QuarantineRoot = Join-Path $script:StateDir 'quarantine'
$script:LogPath = Join-Path $script:GuardDir 'guard.log'
$script:TokenPath = Join-Path $script:GuardDir 'token.txt'
$script:PidPath = Join-Path $script:GuardDir 'guard.pid'
$script:GuardJsonPath = Join-Path $script:GuardDir 'guard.json'
$script:AttemptsPath = Join-Path $script:GuardDir 'attempts.json'
$script:ArmedPath = Join-Path $script:StateDir 'armed.json'
$script:OldProcsPath = Join-Path $script:StateDir 'old-procs.json'
$script:CircuitPath = Join-Path $script:StateDir 'circuit-open.json'
$script:LastErrorPath = Join-Path $script:StateDir 'last-error.txt'
$script:LastResultPath = Join-Path $script:StateDir 'last-result.json'
$script:LastTriggerPath = Join-Path $script:StateDir 'last-trigger.json'
$script:ReadyPath = Join-Path $script:StateDir 'ready.json'
$script:ClickLogPath = Join-Path $script:StateDir 'page-click.log'
$script:LaunchLogPath = Join-Path $script:StateDir 'launch.log'
$script:SessionCheck = Join-Path $script:StateDir 'tools\session-check.mjs'

$script:ListenAddress = [string]$guardConfig.listenAddress
$script:Port = [int]$guardConfig.port
$script:DshHomePath = [string]$guardConfig.dshHome
$script:ProfileDir = [string]$guardConfig.profileDir
$script:ClientExePath = [string]$guardConfig.clientExe
$script:GuardTaskName = [string]$guardConfig.guardTask
$script:ClientTaskName = [string]$guardConfig.clientTask
$script:ReadyTimeoutSeconds = [int]$guardConfig.readyTimeoutSeconds
$script:GracefulTimeoutMilliseconds = [int]$guardConfig.gracefulTimeoutMilliseconds
$script:ClientExeName = [IO.Path]::GetFileName($script:ClientExePath)
$script:ElectronExe = $script:ClientExePath
$script:GuardStartedAt = [DateTimeOffset]::UtcNow
$script:Token = $null
$script:RestartInProgress = $false
$script:CurrentRequestId = ''
$script:CurrentNonce = ''
$script:ReceivedAtMs = 0
$script:ReceivedAt = ''
$script:OldTuples = @()
$script:OldProcessIds = @()
$script:GracefulStartedAt = ''

New-Item -ItemType Directory -Force -Path $script:GuardDir, $script:BackupRoot, $script:QuarantineRoot | Out-Null

function Now-Iso { [DateTimeOffset]::UtcNow.ToString('o') }
function Now-Ms { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

function Write-Log([string]$message) {
  $line = '[' + (Now-Iso) + '] [' + $PID + '] ' + $message
  try { Add-Content -LiteralPath $script:LogPath -Value $line -Encoding UTF8 } catch { }
}

function Write-JsonFile([string]$path, $value, [int]$depth = 9) {
  $tmp = "$path.tmp"
  $json = ConvertTo-Json -InputObject $value -Depth $depth
  [IO.File]::WriteAllText($tmp, $json, [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $tmp -Destination $path -Force
}

function Read-JsonFile([string]$path) {
  try {
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    $raw = [IO.File]::ReadAllText($path)
    if ($raw.Trim() -eq '') { return $null }
    return ConvertFrom-Json -InputObject $raw
  } catch { return $null }
}

function Get-JsonField($object, [string]$name) {
  # Strict mode throws when a property is absent; request bodies are untrusted, so look it up.
  if ($object -eq $null) { return $null }
  $property = $object.PSObject.Properties[$name]
  if ($property -eq $null) { return $null }
  return $property.Value
}

# ---------------------------------------------------------------- Win32 helpers
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DshRestartKitWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@

$script:WindowScratch = New-Object System.Collections.ArrayList
function Get-TopLevelWindows {
  $script:WindowScratch.Clear()
  $callback = [DshRestartKitWin32+EnumWindowsProc]{
    param([IntPtr]$hwnd, [IntPtr]$lparam)
    try {
      $pidValue = [uint32]0
      [DshRestartKitWin32]::GetWindowThreadProcessId($hwnd, [ref]$pidValue) | Out-Null
      $titleBuilder = New-Object System.Text.StringBuilder 512
      [DshRestartKitWin32]::GetWindowText($hwnd, $titleBuilder, 512) | Out-Null
      $classBuilder = New-Object System.Text.StringBuilder 256
      [DshRestartKitWin32]::GetClassName($hwnd, $classBuilder, 256) | Out-Null
      $visible = [DshRestartKitWin32]::IsWindowVisible($hwnd)
      [void]$script:WindowScratch.Add([pscustomobject]@{
        hwnd    = $hwnd.ToInt64()
        pid     = [int]$pidValue
        title   = $titleBuilder.ToString()
        class   = $classBuilder.ToString()
        visible = [bool]$visible
      })
    } catch { }
    return $true
  }
  [DshRestartKitWin32]::EnumWindows($callback, [IntPtr]::Zero) | Out-Null
  return $script:WindowScratch
}

function Send-WmClose([int64]$hwnd) {
  try { return [DshRestartKitWin32]::PostMessage([IntPtr]$hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) } catch { return $false }
}

# ---------------------------------------------------------------- process identity
function Get-ProcessSnapshot {
  $map = @{}
  foreach ($p in Get-CimInstance Win32_Process) {
    $started = $null
    try { if ($p.CreationDate -ne $null) { $started = ([datetime]$p.CreationDate).ToUniversalTime().ToString('o') } } catch { }
    $map[[int]$p.ProcessId] = [pscustomobject]@{
      pid     = [int]$p.ProcessId
      ppid    = [int]$p.ParentProcessId
      name    = [string]$p.Name
      started = $started
      cmd     = [string]$p.CommandLine
    }
  }
  return $map
}

function Get-ProcessIdentity([int]$processId) {
  try {
    $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $processId)
    if ($p -eq $null) { return $null }
    $started = $null
    try { $started = ([datetime]$p.CreationDate).ToUniversalTime().ToString('o') } catch { }
    return [pscustomobject]@{
      pid     = [int]$p.ProcessId
      ppid    = [int]$p.ParentProcessId
      name    = [string]$p.Name
      started = $started
      cmd     = [string]$p.CommandLine
    }
  } catch { return $null }
}

function Test-TupleAlive($tuple) {
  $now = Get-ProcessIdentity ([int]$tuple.pid)
  if ($now -eq $null) { return $false }
  return [string]$now.started -eq [string]$tuple.started
}

function Get-DescendantTuples([int]$rootPid) {
  $snapshot = Get-ProcessSnapshot
  $collected = New-Object System.Collections.Generic.List[object]
  $queue = New-Object System.Collections.Generic.Queue[int]
  $seen = @{}
  $queue.Enqueue($rootPid)
  while ($queue.Count -gt 0) {
    $current = $queue.Dequeue()
    if ($seen.ContainsKey($current)) { continue }
    $seen[$current] = $true
    $proc = $snapshot[$current]
    if ($proc -eq $null) { continue }
    [void]$collected.Add($proc)
    foreach ($candidate in $snapshot.Values) {
      if ($candidate.ppid -eq $current -and -not $seen.ContainsKey($candidate.pid)) { $queue.Enqueue($candidate.pid) }
    }
  }
  return $collected
}

function Get-MainRoot([int]$processId) {
  $current = Get-ProcessIdentity $processId
  $top = $current
  $guard = 0
  while ($current -ne $null -and $current.name -eq $script:ClientExeName -and $guard -lt 16) {
    $top = $current
    $current = Get-ProcessIdentity ([int]$current.ppid)
    $guard += 1
  }
  return $top
}

# ---------------------------------------------------------------- HTTP plumbing
function Read-HttpRequest([System.IO.Stream]$stream) {
  $header = New-Object System.Collections.Generic.List[byte]
  while ($header.Count -lt 16384) {
    $b = $stream.ReadByte()
    if ($b -lt 0) { break }
    [void]$header.Add([byte]$b)
    $n = $header.Count
    if ($n -ge 4 -and $header[$n - 4] -eq 13 -and $header[$n - 3] -eq 10 -and $header[$n - 2] -eq 13 -and $header[$n - 1] -eq 10) { break }
  }
  if ($header.Count -eq 0) { return $null }
  $headText = [Text.Encoding]::ASCII.GetString($header.ToArray())
  $lines = $headText -split "`r`n"
  if ($lines.Count -lt 1) { return $null }
  $requestLine = $lines[0]
  $parts = $requestLine -split ' '
  if ($parts.Count -lt 2) { return @{ error = 'malformed request line'; line = $requestLine } }
  $headers = @{}
  for ($i = 1; $i -lt $lines.Count; $i++) {
    $text = $lines[$i]
    if ($text -eq '') { continue }
    $colon = $text.IndexOf(':')
    if ($colon -lt 1) { continue }
    $name = $text.Substring(0, $colon).Trim().ToLowerInvariant()
    $value = $text.Substring($colon + 1).Trim()
    if ($headers.ContainsKey($name)) { $headers[$name] = [string]$headers[$name] + ', ' + $value } else { $headers[$name] = $value }
  }
  $length = 0
  if ($headers.ContainsKey('content-length')) {
    $parsed = 0
    if ([int]::TryParse([string]$headers['content-length'], [ref]$parsed)) { $length = $parsed }
  }
  if ($length -lt 0 -or $length -gt 131072) { return @{ error = 'body size out of range'; headers = $headers } }
  $body = New-Object byte[] $length
  $read = 0
  while ($read -lt $length) {
    $chunk = $stream.Read($body, $read, $length - $read)
    if ($chunk -le 0) { break }
    $read += $chunk
  }
  return @{
    method  = [string]$parts[0]
    target  = [string]$parts[1]
    version = [string]$parts[2]
    headers = $headers
    body    = [Text.Encoding]::UTF8.GetString($body, 0, $read)
  }
}

function Send-JsonResponse([System.IO.Stream]$stream, [int]$status, [string]$reason, $payload, [hashtable]$extraHeaders = @{}) {
  $json = ConvertTo-Json -InputObject $payload -Depth 8 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  $headerText = 'HTTP/1.1 ' + $status + ' ' + $reason + "`r`n" +
    "content-type: application/json; charset=utf-8`r`n" +
    "cache-control: no-store`r`n" +
    "content-length: " + $bytes.Length + "`r`n" +
    "connection: close`r`n"
  foreach ($key in $extraHeaders.Keys) { $headerText += ([string]$key) + ': ' + ([string]$extraHeaders[$key]) + "`r`n" }
  $headerText += "`r`n"
  $headerBytes = [Text.Encoding]::ASCII.GetBytes($headerText)
  try {
    $stream.Write($headerBytes, 0, $headerBytes.Length)
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush()
  } catch { }
}

function Test-LoopbackClient([System.Net.Sockets.TcpClient]$client) {
  try {
    $address = $client.Client.RemoteEndPoint.Address
    if ($address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetworkV6) {
      return $address.IsIPv4MappedToIPv6 -or $address.Equals([System.Net.IPAddress]::IPv6Loopback)
    }
    return $address.ToString().StartsWith('127.')
  } catch { return $false }
}

function Get-HeaderValue($headers, [string]$name) {
  if ($headers -eq $null) { return $null }
  if ($headers.ContainsKey($name)) { return [string]$headers[$name] }
  return $null
}

function Test-ForbiddenHeaders($headers) {
  if ($headers -eq $null) { return $null }
  foreach ($key in $headers.Keys) {
    if ($key -eq 'origin') { return 'origin header is refused' }
    if ($key.StartsWith('x-forwarded-')) { return 'forwarded headers are refused' }
  }
  return $null
}

function Test-Token($headers) {
  $given = Get-HeaderValue $headers 'x-restart-token'
  if ($given -eq $null -or $script:Token -eq $null) { return $false }
  $a = [Text.Encoding]::UTF8.GetBytes($given.Trim().ToLowerInvariant())
  $b = [Text.Encoding]::UTF8.GetBytes([string]$script:Token)
  if ($a.Length -ne $b.Length) { return $false }
  $diff = 0
  for ($i = 0; $i -lt $a.Length; $i++) { $diff = $diff -bor ($a[$i] -bxor $b[$i]) }
  return $diff -eq 0
}

# ---------------------------------------------------------------- small utilities
function Copy-FileWithDeadline([string]$source, [string]$destination, [int]$timeoutMs) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $input = $null
  $output = $null
  try {
    $input = [IO.File]::Open($source, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    $output = [IO.File]::Open($destination, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $buffer = New-Object byte[] 65536
    while ($true) {
      if ($watch.ElapsedMilliseconds -gt $timeoutMs) { return [pscustomobject]@{ ok = $false; reason = 'timeout'; ms = $watch.ElapsedMilliseconds } }
      $read = $input.Read($buffer, 0, $buffer.Length)
      if ($read -le 0) { break }
      $output.Write($buffer, 0, $read)
    }
    $output.Flush()
    return [pscustomobject]@{ ok = $true; reason = ''; ms = $watch.ElapsedMilliseconds }
  } catch {
    return [pscustomobject]@{ ok = $false; reason = $_.Exception.Message; ms = $watch.ElapsedMilliseconds }
  } finally {
    if ($output -ne $null) { $output.Dispose() }
    if ($input -ne $null) { $input.Dispose() }
  }
}

function Invoke-HttpProbe([string]$url) {
  try {
    $request = [System.Net.WebRequest]::Create($url)
    $request.Method = 'GET'
    $request.Timeout = 3000
    $request.AllowAutoRedirect = $false
    $response = $request.GetResponse()
    $status = [int]$response.StatusCode
    $response.Close()
    return [pscustomobject]@{ ok = ($status -ge 200 -and $status -lt 400); status = $status; error = $null }
  } catch [System.Net.WebException] {
    $response = $_.Exception.Response
    if ($response -ne $null) {
      $status = [int]$response.StatusCode
      try { $response.Close() } catch { }
      return [pscustomobject]@{ ok = ($status -ge 200 -and $status -lt 400); status = $status; error = $_.Exception.Message }
    }
    return [pscustomobject]@{ ok = $false; status = 0; error = $_.Exception.Message }
  } catch {
    return [pscustomobject]@{ ok = $false; status = 0; error = $_.Exception.Message }
  }
}

function Quote-ProcessArgument([string]$value) {
  # Windows paths cannot contain a double quote; wrapping each argument keeps spaces intact.
  return '"' + $value + '"'
}

function Get-SessionCheckResult([string[]]$arguments) {
  $outFile = Join-Path $script:GuardDir ('session-check-' + [guid]::NewGuid().ToString('n') + '.json')
  $errFile = $outFile + '.err'
  try {
    $previous = [Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'Process')
    [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', '1', 'Process')
    $argLine = (@($script:SessionCheck) + $arguments | ForEach-Object { Quote-ProcessArgument ([string]$_) }) -join ' '
    $proc = Start-Process -FilePath $script:ElectronExe -ArgumentList $argLine -WindowStyle Hidden -PassThru -Wait -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    $text = ''
    if (Test-Path -LiteralPath $outFile) { $text = [IO.File]::ReadAllText($outFile) }
    $errorText = ''
    if (Test-Path -LiteralPath $errFile) { $errorText = [IO.File]::ReadAllText($errFile) }
    try { $json = ConvertFrom-Json -InputObject $text } catch { $json = $null }
    return [pscustomobject]@{ exitCode = $proc.ExitCode; json = $json; raw = $text; stderr = $errorText }
  } catch {
    return [pscustomobject]@{ exitCode = -1; json = $null; raw = ''; stderr = $_.Exception.Message }
  } finally {
    [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', $previous, 'Process')
    Remove-Item -LiteralPath $outFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
  }
}

function Get-SessionTailReport([string]$livePath, [string]$backupPath) {
  if (-not (Test-Path -LiteralPath $script:SessionCheck)) {
    return [pscustomobject]@{ ok = $false; reason = 'tools\session-check.mjs is missing'; keepLive = $null }
  }
  $result = Get-SessionCheckResult @('--file', $livePath, '--backup', $backupPath)
  if ($result.json -eq $null) {
    return [pscustomobject]@{ ok = $false; reason = 'session check produced no JSON'; raw = $result.raw; stderr = $result.stderr }
  }
  return $result.json
}

# ---------------------------------------------------------------- restart phases
function Invoke-BackupSession([string]$sessionPath, [string]$stamp) {
  $directory = Join-Path $script:BackupRoot $stamp
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  $destination = Join-Path $directory 'session.v4.jsonl.zstd'
  $copy = Copy-FileWithDeadline -source $sessionPath -destination $destination -timeoutMs 5000
  return [pscustomobject]@{
    ok           = $copy.ok
    reason       = $copy.reason
    milliseconds = $copy.ms
    path         = $destination
    directory    = $directory
    bytes        = $(if (Test-Path -LiteralPath $destination) { (Get-Item -LiteralPath $destination).Length } else { 0 })
  }
}

function Get-ClientWindows([int[]]$processIds) {
  return @(Get-TopLevelWindows | Where-Object { $_.visible -and ($processIds -contains $_.pid) -and $_.title -ne '' })
}

function Invoke-GracefulClose {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $targets = @()
  foreach ($window in (Get-ClientWindows $script:OldProcessIds)) {
    $sent = Send-WmClose $window.hwnd
    $targets += [pscustomobject]@{ hwnd = $window.hwnd; title = $window.title; class = $window.class; pid = $window.pid; wmCloseSent = $sent }
  }
  $deadline = (Now-Ms) + $script:GracefulTimeoutMilliseconds
  $alive = @()
  while ((Now-Ms) -lt $deadline) {
    $alive = @()
    foreach ($tuple in $script:OldTuples) { if (Test-TupleAlive $tuple) { $alive += $tuple } }
    if ($alive.Count -eq 0) { break }
    Start-Sleep -Milliseconds 150
  }
  $watch.Stop()
  return [pscustomobject]@{
    startedAt  = $script:GracefulStartedAt
    finishedAt = (Now-Iso)
    elapsedMs  = $watch.ElapsedMilliseconds
    windows    = $targets
    survived   = $alive.Count
    result     = $(if ($alive.Count -eq 0) { 'closed by wm-close' } else { 'still alive after ' + $script:GracefulTimeoutMilliseconds + 'ms' })
  }
}

function Invoke-PreciseKill {
  $events = New-Object System.Collections.ArrayList
  foreach ($tuple in $script:OldTuples) {
    if (-not (Test-TupleAlive $tuple)) { [void]$events.Add([pscustomobject]@{ pid = $tuple.pid; action = 'already-gone' }); continue }
    $identity = Get-ProcessIdentity ([int]$tuple.pid)
    if ($identity -eq $null -or [string]$identity.started -ne [string]$tuple.started) {
      [void]$events.Add([pscustomobject]@{ pid = $tuple.pid; action = 'skipped-identity-changed' })
      continue
    }
    $output = ''
    try { $output = (& taskkill.exe /F /PID $tuple.pid 2>&1 | Out-String).Trim() } catch { $output = $_.Exception.Message }
    [void]$events.Add([pscustomobject]@{ pid = $tuple.pid; action = 'taskkill'; exitCode = $LASTEXITCODE; output = $output })
  }
  Start-Sleep -Milliseconds 700
  $stillAlive = @()
  foreach ($tuple in $script:OldTuples) { if (Test-TupleAlive $tuple) { $stillAlive += $tuple } }
  if ($stillAlive.Count -gt 0) {
    $mainTuple = $script:OldTuples[0]
    $mainNow = Get-ProcessIdentity ([int]$mainTuple.pid)
    if ($mainNow -ne $null -and [string]$mainNow.started -eq [string]$mainTuple.started) {
      $output = ''
      try { $output = (& taskkill.exe /F /T /PID $mainTuple.pid 2>&1 | Out-String).Trim() } catch { $output = $_.Exception.Message }
      [void]$events.Add([pscustomobject]@{ pid = $mainTuple.pid; action = 'taskkill-tree'; exitCode = $LASTEXITCODE; output = $output })
    }
    Start-Sleep -Milliseconds 700
    $stillAlive = @()
    foreach ($tuple in $script:OldTuples) { if (Test-TupleAlive $tuple) { $stillAlive += $tuple } }
  }
  return [pscustomobject]@{
    events      = @($events)
    stillAlive  = @($stillAlive)
    completedAt = (Now-Iso)
  }
}

function Find-NewMainProcess([int[]]$oldProcessIds, [long]$notBeforeMs = 0) {
  $snapshot = Get-ProcessSnapshot
  $candidates = New-Object System.Collections.ArrayList
  foreach ($proc in $snapshot.Values) {
    if ($proc.name -ne $script:ClientExeName) { continue }
    if ($proc.pid -le 4) { continue }
    if ($oldProcessIds -contains $proc.pid) { continue }
    # Only processes started after this relaunch attempt count. Another DSH Desktop instance that
    # was already running must never be mistaken for our new main process.
    if ($notBeforeMs -gt 0) {
      if ($proc.started -eq $null -or $proc.started -eq '') { continue }
      try {
        $startedMs = [DateTimeOffset]::Parse([string]$proc.started, [Globalization.CultureInfo]::InvariantCulture).ToUnixTimeMilliseconds()
      } catch { continue }
      if ($startedMs -lt $notBeforeMs) { continue }
    }
    if ($proc.cmd -ne '' -and $proc.cmd -ne $null) {
      if ($proc.cmd -match '--type=') { continue }
      if ($proc.cmd -match 'runner\.js') { continue }
      if ($proc.cmd -match 'desktop-host') { continue }
    }
    if ($proc.ppid -gt 0 -and ($oldProcessIds -contains $proc.ppid)) { continue }
    $candidates.Add($proc) | Out-Null
  }
  return @($candidates | Sort-Object started)
}

function Wait-NewInstance([int[]]$oldProcessIds, [int]$timeoutSeconds, [long]$notBeforeMs = 0) {
  $deadline = (Now-Ms) + ($timeoutSeconds * 1000)
  $main = $null
  $ready = $null
  $probe = $null
  $lastError = 'no new client process observed'
  while ((Now-Ms) -lt $deadline) {
    if ($main -eq $null) {
      $found = @(Find-NewMainProcess -oldProcessIds $oldProcessIds -notBeforeMs $notBeforeMs)
      if ($found.Count -gt 0) {
        $main = $found[0]
        Write-Log ('new main candidate pid=' + $main.pid + ' started=' + $main.started + ' ppid=' + $main.ppid)
      }
    }
    if ($main -ne $null) {
      $ready = Read-JsonFile $script:ReadyPath
      if ($ready -ne $null -and [int]$ready.ppid -eq [int]$main.pid) {
        $aliveHost = Get-ProcessIdentity ([int]$ready.pid)
        if ($aliveHost -ne $null) {
          $url = [string]$ready.url
          if ($url -ne '' -and $url -ne $null) {
            $probe = Invoke-HttpProbe $url
            if ($probe.ok) {
              return [pscustomobject]@{ ok = $true; main = $main; ready = $ready; probe = $probe; error = $null }
            }
            $lastError = 'probe status ' + $probe.status + ' ' + $probe.error
          } else {
            $lastError = 'ready.json has no authenticated url'
          }
        }
      }
    }
    Start-Sleep -Milliseconds 250
  }
  return [pscustomobject]@{ ok = $false; main = $main; ready = $ready; probe = $probe; error = $lastError }
}

function Wait-NewMainProcess([int[]]$oldProcessIds, [int]$timeoutSeconds, [long]$notBeforeMs = 0) {
  $deadline = (Now-Ms) + ($timeoutSeconds * 1000)
  while ((Now-Ms) -lt $deadline) {
    $found = @(Find-NewMainProcess -oldProcessIds $oldProcessIds -notBeforeMs $notBeforeMs)
    if ($found.Count -gt 0) { return [pscustomobject]@{ ok = $true; main = $found[0]; error = $null } }
    Start-Sleep -Milliseconds 250
  }
  return [pscustomobject]@{ ok = $false; main = $null; error = 'no new client process observed' }
}

function Start-ClientTask {
  $output = ''
  try { $output = (& schtasks.exe /Run /TN $script:ClientTaskName 2>&1 | Out-String).Trim() } catch { $output = $_.Exception.Message }
  Write-Log ('start-client-task exit=' + $LASTEXITCODE + ' output=' + ($output -replace "`r?`n", ' '))
  return [pscustomobject]@{ exitCode = $LASTEXITCODE; output = $output }
}

function Set-AttemptFailure([string]$requestId, [string]$nonce, [string]$reason) {
  $list = @()
  $existing = Read-JsonFile $script:AttemptsPath
  if ($existing -ne $null -and $existing.failures -ne $null) { $list = @($existing.failures) }
  $nowMs = Now-Ms
  $list = @($list | Where-Object { ($nowMs - [long]$_.atMs) -le 60000 })
  $list += [pscustomobject]@{ atMs = $nowMs; at = (Now-Iso); requestId = $requestId; nonce = $nonce; reason = $reason }
  Write-JsonFile $script:AttemptsPath ([pscustomobject]@{ failures = $list; updatedAt = (Now-Iso) })
  return $list
}

function Enter-CircuitOpen([string]$requestId, [string]$nonce, [string]$reason, $failures) {
  $marker = [pscustomobject]@{
    open = $true
    openedAt = (Now-Iso)
    requestId = $requestId
    nonce = $nonce
    reason = $reason
    failures = @($failures)
    note = 'Delete this file to reset the circuit breaker. Automatic relaunch is suspended.'
  }
  Write-JsonFile $script:CircuitPath $marker
  Write-Log ('CIRCUIT-OPEN requestId=' + $requestId + ' nonce=' + $nonce + ' reason=' + $reason)
  return $marker
}

function Get-QuarantineTarget([string]$stamp) {
  $installed = Join-Path $script:ProfileDir 'node_modules\dsh-restart-button'
  $target = Join-Path (Join-Path $script:QuarantineRoot $stamp) 'dsh-restart-button'
  return [pscustomobject]@{ installed = $installed; target = $target }
}

function Enter-SafeMode([string]$stamp) {
  $paths = Get-QuarantineTarget $stamp
  $record = [pscustomobject]@{ at = (Now-Iso); source = $paths.installed; target = $paths.target; moved = $false; error = $null }
  try {
    if (-not (Test-Path -LiteralPath $paths.installed)) { $record.error = 'installed bundle not found'; return $record }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $paths.target) | Out-Null
    Move-Item -LiteralPath $paths.installed -Destination $paths.target -Force
    $record.moved = $true
    Write-Log ('safe-mode: quarantined plugin bundle to ' + $paths.target)
  } catch {
    $record.error = $_.Exception.Message
    Write-Log ('safe-mode: quarantine failed: ' + $_.Exception.Message)
  }
  return $record
}

function Write-FailureNote([string]$requestId, [string]$nonce, [string]$reason, $details) {
  $text = @()
  $text += 'DSH restart failed'
  $text += 'requestId=' + $requestId
  $text += 'nonce=' + $nonce
  $text += 'time=' + (Now-Iso)
  $text += 'reason=' + $reason
  $text += 'details=' + (ConvertTo-Json -InputObject $details -Depth 6 -Compress)
  $text += 'Circuit breaker file: ' + $script:CircuitPath
  $text += 'Delete the circuit file to allow another attempt.'
  [IO.File]::WriteAllText($script:LastErrorPath, ($text -join "`r`n"), [Text.UTF8Encoding]::new($false))
}

function Stop-FailedNewInstance($waitResult) {
  if ($waitResult -eq $null -or $waitResult.main -eq $null) { return }
  $tuple = $waitResult.main
  if (-not (Test-TupleAlive $tuple)) { return }
  $identity = Get-ProcessIdentity ([int]$tuple.pid)
  if ($identity -eq $null -or [string]$identity.started -ne [string]$tuple.started) { return }
  try {
    $output = (& taskkill.exe /F /T /PID $tuple.pid 2>&1 | Out-String).Trim()
    Write-Log ('killed failed new instance pid=' + $tuple.pid + ' exit=' + $LASTEXITCODE + ' out=' + ($output -replace "`r?`n", ' '))
  } catch {
    Write-Log ('failed to kill new instance: ' + $_.Exception.Message)
  }
  Start-Sleep -Milliseconds 600
}

# ---------------------------------------------------------------- request handling
function Handle-Request([System.Net.Sockets.TcpClient]$client) {
  $stream = $client.GetStream()
  $stream.ReadTimeout = 10000
  $stream.WriteTimeout = 10000
  $requestId = [guid]::NewGuid().ToString()
  $remote = 'unknown'
  try { $remote = $client.Client.RemoteEndPoint.ToString() } catch { }
  $request = $null
  try { $request = Read-HttpRequest $stream } catch { $request = $null }
  if ($request -eq $null -or $request.ContainsKey('error')) {
    $reason = 'bad request'
    if ($request -ne $null -and $request.ContainsKey('error')) { $reason = [string]$request['error'] }
    Write-Log ('request requestId=' + $requestId + ' remote=' + $remote + ' result=400 reason=' + $reason)
    Send-JsonResponse $stream 400 'Bad Request' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = $reason })
    return
  }
  $method = ([string]$request.method).ToUpperInvariant()
  $path = [string]$request.target
  $queryIndex = $path.IndexOf('?')
  if ($queryIndex -ge 0) { $path = $path.Substring(0, $queryIndex) }
  $headers = $request.headers
  Write-Log ('request requestId=' + $requestId + ' remote=' + $remote + ' method=' + $method + ' path=' + $path)

  if (-not (Test-LoopbackClient $client)) {
    Write-Log ('reject requestId=' + $requestId + ' reason=non-loopback remote=' + $remote)
    Send-JsonResponse $stream 403 'Forbidden' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'loopback only' })
    return
  }
  $forbidden = Test-ForbiddenHeaders $headers
  if ($forbidden -ne $null) {
    Write-Log ('reject requestId=' + $requestId + ' reason=' + $forbidden)
    Send-JsonResponse $stream 403 'Forbidden' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = $forbidden })
    return
  }
  if (-not (Test-Token $headers)) {
    Write-Log ('reject requestId=' + $requestId + ' reason=missing-or-wrong-token')
    Send-JsonResponse $stream 401 'Unauthorized' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'missing or wrong restart token' })
    return
  }

  if ($path -eq '/health') {
    if ($method -ne 'POST' -and $method -ne 'GET') {
      Send-JsonResponse $stream 405 'Method Not Allowed' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'method not allowed' }) @{ allow = 'GET, POST' }
      return
    }
    Write-Log ('health requestId=' + $requestId + ' inProgress=' + $script:RestartInProgress)
    Send-JsonResponse $stream 200 'OK' ([pscustomobject]@{
      ok = $true; requestId = $requestId; pid = $PID; startedAt = $script:GuardStartedAt.ToString('o')
      restartInProgress = $script:RestartInProgress; circuitOpen = (Test-Path -LiteralPath $script:CircuitPath)
    })
    return
  }

  if ($path -ne '/restart') {
    Write-Log ('reject requestId=' + $requestId + ' reason=unknown-path')
    Send-JsonResponse $stream 404 'Not Found' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'unknown path' })
    return
  }
  if ($method -ne 'POST') {
    Write-Log ('reject requestId=' + $requestId + ' reason=method-not-allowed')
    Send-JsonResponse $stream 405 'Method Not Allowed' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'method not allowed' }) @{ allow = 'POST' }
    return
  }
  $mediaType = ''
  if ($headers.ContainsKey('content-type')) { $mediaType = ([string]$headers['content-type']).Split(';')[0].Trim().ToLowerInvariant() }
  if ($mediaType -ne 'application/json') {
    Write-Log ('reject requestId=' + $requestId + ' reason=content-type=' + $mediaType)
    Send-JsonResponse $stream 415 'Unsupported Media Type' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'content type must be application/json' })
    return
  }

  $payload = $null
  try { $payload = ConvertFrom-Json -InputObject ([string]$request.body) } catch { $payload = $null }
  $hasRequestId = $false
  if ($payload -ne $null -and $payload -is [pscustomobject]) {
    $candidateId = Get-JsonField $payload 'requestId'
    if ($candidateId -ne $null -and [string]$candidateId -ne '') { $hasRequestId = $true }
  }
  if (-not $hasRequestId) {
    Write-Log ('reject requestId=' + $requestId + ' reason=bad-json')
    Send-JsonResponse $stream 400 'Bad Request' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'body must be a JSON object with requestId' })
    return
  }

  if ($script:RestartInProgress) {
    Write-Log ('reject requestId=' + $requestId + ' reason=restart-in-progress')
    Send-JsonResponse $stream 409 'Conflict' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'a restart is already in progress' })
    return
  }
  if (Test-Path -LiteralPath $script:CircuitPath) {
    Write-Log ('reject requestId=' + $requestId + ' reason=circuit-open')
    Send-JsonResponse $stream 429 'Too Many Requests' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'circuit breaker is open; delete circuit-open.json to reset' })
    return
  }
  $lastTrigger = Read-JsonFile $script:LastTriggerPath
  if ($lastTrigger -ne $null -and $lastTrigger.acceptedAtMs -ne $null) {
    if (((Now-Ms) - [long]$lastTrigger.acceptedAtMs) -lt 3000) {
      Write-Log ('reject requestId=' + $requestId + ' reason=duplicate-trigger windowMs=' + ((Now-Ms) - [long]$lastTrigger.acceptedAtMs))
      Send-JsonResponse $stream 409 'Conflict' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'duplicate trigger inside 3s window' })
      return
    }
  }

  $script:RestartInProgress = $true
  try {
    Invoke-Restart -stream $stream -request $request -requestId $requestId -remote $remote
  } catch {
    Write-Log ('restart handler failed requestId=' + $requestId + ' error=' + $_.Exception.Message + ' stack=' + (($_.ScriptStackTrace) -replace "`r?`n", ' | '))
    $failed = [pscustomobject]@{
      ok = $false; phase = 'handler-error'; requestId = $script:CurrentRequestId; nonce = $script:CurrentNonce
      httpRequestId = $requestId; error = $_.Exception.Message; at = (Now-Iso)
    }
    try { Write-JsonFile $script:LastResultPath $failed } catch { }
    try {
      Send-JsonResponse $stream 500 'Internal Server Error' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = 'restart handler failed: ' + $_.Exception.Message })
    } catch { }
  } finally {
    $script:RestartInProgress = $false
    Remove-Item -LiteralPath $script:ArmedPath -Force -ErrorAction SilentlyContinue
  }
}

function Invoke-Restart($stream, $request, [string]$requestId, [string]$remote) {
  $clickedAtMs = Now-Ms
  $payload = ConvertFrom-Json -InputObject ([string]$request.body)
  $httpRequestId = $requestId
  $pageRequestId = [string](Get-JsonField $payload 'requestId')
  if ($pageRequestId -eq '') { throw 'payload.requestId is required' }
  # From here the page's request id is the chain id: it links guard.log, page-click.log and last-result.json.
  $requestId = $pageRequestId
  $triggerAtIso = [string](Get-JsonField $payload 'triggerAt')
  $parsedTrigger = [DateTimeOffset]::MinValue
  if ($triggerAtIso -ne '' -and [DateTimeOffset]::TryParse($triggerAtIso, [ref]$parsedTrigger)) {
    $clickedAtMs = $parsedTrigger.ToUnixTimeMilliseconds()
  }
  $nonce = [guid]::NewGuid().ToString()
  $script:CurrentRequestId = $requestId
  $script:CurrentNonce = $nonce
  $sessionId = [string](Get-JsonField $payload 'sessionId')
  $sessionPath = [string](Get-JsonField $payload 'sessionPath')
  $mainPid = 0
  [int]::TryParse([string](Get-JsonField $payload 'mainPid'), [ref]$mainPid) | Out-Null
  if ($mainPid -le 0) { throw 'payload.mainPid is required' }
  $hostPid = 0
  [int]::TryParse([string](Get-JsonField $payload 'hostPid'), [ref]$hostPid) | Out-Null
  if ($hostPid -le 0) { throw 'payload.hostPid is required' }

  # 1. Old instance identity: topmost DSH ancestor of the requesting host, verified live.
  $main = Get-MainRoot $hostPid
  if ($main -eq $null -or $main.pid -ne $mainPid) {
    throw ('requesting process ' + $hostPid + ' does not descend from main pid ' + $mainPid)
  }
  $oldTuples = @(Get-DescendantTuples $main.pid)
  $oldPids = @($oldTuples | ForEach-Object { $_.pid })
  $script:OldTuples = $oldTuples
  $script:OldProcessIds = $oldPids
  $record = [pscustomobject]@{
    nonce = $nonce
    writtenAt = (Now-Iso)
    requestId = $requestId
    httpRequestId = $httpRequestId
    source = 'button'
    requestedBy = $remote
    hostPid = $hostPid
    main = $main
    tuples = @($oldTuples)
  }
  Write-JsonFile $script:OldProcsPath $record
  Write-Log ('old-instance nonce=' + $nonce + ' main=' + $main.pid + ' tuples=' + $oldTuples.Count + ' host=' + $hostPid)

  # 2. Session backup: only the viewed session file, 5s copy deadline. Nothing is stopped if it fails.
  if (-not (Test-Path -LiteralPath $sessionPath)) { throw ('session file not found: ' + $sessionPath) }
  $resolvedRoom = [IO.Path]::GetFullPath($sessionPath)
  $sessionsRoot = [IO.Path]::GetFullPath((Join-Path $script:DshHomePath 'sessions')) + [IO.Path]::DirectorySeparatorChar
  if (-not $resolvedRoom.StartsWith($sessionsRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw ('refusing to copy a file outside the sessions root: ' + $resolvedRoom)
  }
  $stamp = [DateTimeOffset]::Now.ToString('yyyyMMdd-HHmmss-fff')
  $backup = Invoke-BackupSession -sessionPath $sessionPath -stamp $stamp
  Write-Log ('backup nonce=' + $nonce + ' ok=' + $backup.ok + ' ms=' + $backup.milliseconds + ' bytes=' + $backup.bytes + ' path=' + $backup.path + ' reason=' + $backup.reason)
  if (-not $backup.ok) {
    $msg = 'session backup failed: ' + $backup.reason
    Write-FailureNote -requestId $requestId -nonce $nonce -reason $msg -details $backup
    Send-JsonResponse $stream 500 'Internal Server Error' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = $msg })
    return
  }

  # 3. The relaunch path must exist before the client is allowed to die.
  $clientTaskQuery = (& schtasks.exe /Query /TN $script:ClientTaskName /FO LIST 2>&1 | Out-String).Trim()
  $clientTaskExit = $LASTEXITCODE
  if ($clientTaskExit -ne 0) {
    $msg = 'client scheduled task is not registered: ' + $script:ClientTaskName
    Write-FailureNote -requestId $requestId -nonce $nonce -reason $msg -details ([pscustomobject]@{ output = $clientTaskQuery })
    Send-JsonResponse $stream 500 'Internal Server Error' ([pscustomobject]@{ ok = $false; requestId = $requestId; error = $msg })
    return
  }

  # 4. Arm, persist the accepted trigger, and answer before anything is stopped.
  $armed = [pscustomobject]@{ nonce = $nonce; requestId = $requestId; phase = 'restarting'; startedAt = (Now-Iso) }
  Write-JsonFile $script:ArmedPath $armed
  Write-JsonFile $script:LastTriggerPath ([pscustomobject]@{ acceptedAtMs = (Now-Ms); requestId = $requestId; nonce = $nonce })
  Send-JsonResponse $stream 202 'Accepted' ([pscustomobject]@{
    ok = $true; requestId = $requestId; nonce = $nonce; backupPath = $backup.path; backupMs = $backup.milliseconds
  })

  # 5. Let the Host finish writing page-click.log before the process disappears.
  $clickDeadline = (Now-Ms) + 2000
  $clickFound = $false
  while ((Now-Ms) -lt $clickDeadline) {
    if (Test-Path -LiteralPath $script:ClickLogPath) {
      if ((Get-Content -LiteralPath $script:ClickLogPath -Raw -ErrorAction SilentlyContinue) -match [regex]::Escape($requestId)) { $clickFound = $true; break }
    }
    Start-Sleep -Milliseconds 100
  }
  Write-Log ('page-click nonce=' + $nonce + ' requestId=' + $requestId + ' found=' + $clickFound)

  # 6. Graceful close, then precise kill by (pid, start time).
  $script:GracefulStartedAt = Now-Iso
  $graceful = Invoke-GracefulClose
  Write-Log ('graceful nonce=' + $nonce + ' started=' + $graceful.startedAt + ' result=' + $graceful.result + ' survived=' + $graceful.survived + ' windows=' + @($graceful.windows).Count)
  $kill = Invoke-PreciseKill
  Write-Log ('kill nonce=' + $nonce + ' events=' + @($kill.events).Count + ' stillAlive=' + @($kill.stillAlive).Count)
  Remove-Item -LiteralPath $script:ReadyPath -Force -ErrorAction SilentlyContinue

  # 7. Tail integrity BEFORE the replacement can open the same session file.
  $tail = Get-SessionTailReport -livePath $sessionPath -backupPath $backup.path
  $merge = $null
  try {
    if ($tail -ne $null -and $tail.compare -ne $null -and $tail.compare.appendedOnly -eq $true -and $tail.compare.extraAllParseable -ne $false) {
      Write-Log ('session-tail nonce=' + $nonce + ' result=keep-live extraLines=' + $tail.compare.extraLines)
    } elseif ($tail -ne $null -and (($tail.decompressOk -eq $true) -or ([int]$tail.lineCount -gt 0))) {
      # A torn final frame still yields every complete frame; merge keeps those complete lines.
      $mergedPath = $sessionPath + '.merged'
      $mergeResult = Get-SessionCheckResult @('--merge', '--backup', $backup.path, '--live', $sessionPath, '--out', $mergedPath)
      if ($mergeResult.exitCode -eq 0 -and (Test-Path -LiteralPath $mergedPath)) {
        $beforeMerge = Join-Path $backup.directory 'live-before-merge.zstd'
        Copy-Item -LiteralPath $sessionPath -Destination $beforeMerge -Force
        Move-Item -LiteralPath $mergedPath -Destination $sessionPath -Force
        $merge = [pscustomobject]@{ performed = $true; mergedPath = $sessionPath; preservedLive = $beforeMerge; detail = $mergeResult.json; timing = 'before new instance start' }
      } else {
        $merge = [pscustomobject]@{ performed = $false; reason = 'merge command failed'; detail = $mergeResult.json; stderr = $mergeResult.stderr }
      }
      Write-Log ('session-tail nonce=' + $nonce + ' result=merge-rewrite performed=' + $merge.performed + ' liveDecompressOk=' + $tail.decompressOk + ' liveLines=' + $tail.lineCount)
    } else {
      $merge = [pscustomobject]@{ performed = $false; reason = 'live file cannot be read at all; report only' }
      Write-Log ('session-tail nonce=' + $nonce + ' result=report-only reason=live-unreadable')
    }
  } catch {
    $merge = [pscustomobject]@{ performed = $false; reason = $_.Exception.Message }
    Write-Log ('session-tail error nonce=' + $nonce + ' ' + $_.Exception.Message)
  }

  # 8. Relaunch through the dedicated task, with one bounded retry and a circuit breaker.
  $attempts = @()
  $start = $null
  $searchBaseMs = (Now-Ms) - 1500
  $launch1 = Start-ClientTask
  $wait1 = Wait-NewInstance -oldProcessIds $oldPids -timeoutSeconds $script:ReadyTimeoutSeconds -notBeforeMs $searchBaseMs
  if (-not $wait1.ok) {
    Write-Log ('launch-1 failed nonce=' + $nonce + ' reason=' + $wait1.error)
    $attempts = @(Set-AttemptFailure -requestId $requestId -nonce $nonce -reason ('client did not become ready: ' + $wait1.error))
    if ($attempts.Count -lt 2) {
      Stop-FailedNewInstance $wait1
      Write-Log ('launch-2 retry nonce=' + $nonce)
      $searchBaseMs = (Now-Ms) - 1500
      $launch2 = Start-ClientTask
      $wait2 = Wait-NewInstance -oldProcessIds $oldPids -timeoutSeconds $script:ReadyTimeoutSeconds -notBeforeMs $searchBaseMs
      if ($wait2.ok) {
        $wait1 = $wait2
        $start = $launch2
      } else {
        Write-Log ('launch-2 failed nonce=' + $nonce + ' reason=' + $wait2.error)
        $attempts = @(Set-AttemptFailure -requestId $requestId -nonce $nonce -reason ('retry did not become ready: ' + $wait2.error))
        $wait1 = $wait2
      }
    }
  } else {
    $start = $launch1
  }

  if (-not $wait1.ok) {
    Stop-FailedNewInstance $wait1
    $circuit = Enter-CircuitOpen -requestId $requestId -nonce $nonce -reason 'two startup failures inside 60 seconds' -failures $attempts
    $quarantine = Enter-SafeMode $stamp
    $searchBaseMs = (Now-Ms) - 1500
    $safeStart = Start-ClientTask
    $safeWait = Wait-NewMainProcess -oldProcessIds $oldPids -timeoutSeconds $script:ReadyTimeoutSeconds -notBeforeMs $searchBaseMs
    if (-not $safeWait.ok) {
      Write-Log ('safe-mode failed nonce=' + $nonce + ' reason=' + $safeWait.error)
      Write-FailureNote -requestId $requestId -nonce $nonce -reason ('safe mode did not start either: ' + $safeWait.error) -details ([pscustomobject]@{ attempts = $attempts; quarantine = $quarantine })
    } else {
      Write-Log ('safe-mode started pid=' + $safeWait.main.pid + ' nonce=' + $nonce)
    }
    $result = [pscustomobject]@{
      ok = $false; phase = 'circuit-open'; requestId = $requestId; nonce = $nonce; circuit = $circuit
      quarantine = $quarantine; safeStart = $safeStart; safeWait = $safeWait; old = $record; backup = $backup
      graceful = $graceful; kill = $kill; tail = $tail; merge = $merge; attempts = $attempts
    }
    Write-JsonFile $script:LastResultPath $result
    return
  }

  $probeAt = Now-Iso
  $probeAtMs = Now-Ms
  $newMain = $wait1.main
  $ready = $wait1.ready
  $probe = $wait1.probe
  Remove-Item -LiteralPath $script:ReadyPath -Force -ErrorAction SilentlyContinue
  Write-JsonFile $script:AttemptsPath ([pscustomobject]@{ failures = @(); updatedAt = (Now-Iso) })
  $success = [pscustomobject]@{
    ok = $true
    phase = 'ready'
    requestId = $requestId
    httpRequestId = $httpRequestId
    nonce = $nonce
    receivedAtMs = $script:ReceivedAtMs
    receivedAt = $script:ReceivedAt
    triggeredAtMs = $clickedAtMs
    triggeredAt = ([DateTimeOffset]::FromUnixTimeMilliseconds($clickedAtMs)).ToString('o')
    graceful = $graceful
    gracefulAt = $graceful.startedAt
    gracefulResult = $graceful.result
    gracefulMs = $graceful.elapsedMs
    probeAt = $probeAt
    probeAtMs = $probeAtMs
    probeStatus = $probe.status
    newMain = $newMain
    ready = $ready
    sessionId = $sessionId
    sessionPath = $sessionPath
    oldProcsPath = $script:OldProcsPath
    backup = $backup
    kill = $kill
    tail = $tail
    merge = $merge
    attempts = @()
  }
  Write-JsonFile $script:LastResultPath $success
  Write-Log ('ready nonce=' + $nonce + ' requestId=' + $requestId + ' newMain=' + $newMain.pid + ' port=' + $ready.port + ' probe=' + $probe.status + ' elapsedToProbeMs=' + ($probeAtMs - $script:ReceivedAtMs))
}

# ---------------------------------------------------------------- token / startup
function Initialize-Token {
  if (Test-Path -LiteralPath $script:TokenPath) {
    $existing = ([IO.File]::ReadAllText($script:TokenPath)).Trim()
    if ($existing -match '^[a-f0-9]{64}$') { return $existing }
  }
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $rng.Dispose()
  $hex = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  [IO.File]::WriteAllText($script:TokenPath, $hex, [Text.UTF8Encoding]::new($false))
  return $hex
}

function Initialize-Listener {
  $address = [System.Net.IPAddress]::Parse($script:ListenAddress)
  $listener = New-Object System.Net.Sockets.TcpListener($address, $script:Port)
  $listener.Start(50)
  return $listener
}

# ---------------------------------------------------------------- main
$listener = $null
try {
  $listener = Initialize-Listener
} catch {
  # Another guard owns the port. Exit silently so the single instance keeps the log.
  try { [IO.File]::WriteAllText((Join-Path $script:GuardDir 'duplicate-start.log'), (Now-Iso) + ' bind failed: ' + $_.Exception.Message + "`r`n", [Text.UTF8Encoding]::new($false)) } catch { }
  exit 0
}

try {
  $script:Token = Initialize-Token
  [IO.File]::WriteAllText($script:PidPath, [string]$PID, [Text.UTF8Encoding]::new($false))
  Write-JsonFile $script:GuardJsonPath ([pscustomobject]@{
    pid = $PID; startedAt = $script:GuardStartedAt.ToString('o'); listen = ($script:ListenAddress + ':' + $script:Port)
    guardTask = $script:GuardTaskName; clientTask = $script:ClientTaskName; tokenPath = $script:TokenPath
  })
  Write-Log ('guard started pid=' + $PID + ' listen=' + $script:ListenAddress + ':' + $script:Port + ' tokenPath=' + $script:TokenPath)
  while ($true) {
    $client = $null
    try {
      $client = $listener.AcceptTcpClient()
      $script:ReceivedAtMs = Now-Ms
      $script:ReceivedAt = (Now-Iso)
      Handle-Request $client
    } catch {
      Write-Log ('connection handler error: ' + $_.Exception.Message)
    } finally {
      if ($client -ne $null) { try { $client.Close() } catch { } }
    }
  }
} finally {
  Write-Log ('guard exiting pid=' + $PID)
  if ($listener -ne $null) { try { $listener.Stop() } catch { } }
  Remove-Item -LiteralPath $script:PidPath -Force -ErrorAction SilentlyContinue
}
