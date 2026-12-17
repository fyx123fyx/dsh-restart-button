#requires -Version 5.1
<#
  Remove the two scheduled tasks and stop the guard of dsh-restart-button.
  Run this AFTER removing or disabling the plugin; otherwise the plugin provisions the kit again
  on its next launch. Backups and logs under <StateDir> are kept on purpose.
#>
[CmdletBinding()]
param(
  [string]$StateDir = (Join-Path $env:USERPROFILE '.dsh\restart-kit')
)

$ErrorActionPreference = 'Stop'
$StateDir = [IO.Path]::GetFullPath($StateDir)
$GuardTask = 'DSH Restart Guard'
$ClientTask = 'DSH Restart Client'
$configPath = Join-Path $StateDir 'config.json'
if (Test-Path -LiteralPath $configPath) {
  try {
    $config = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($configPath))
    $GuardTask = [string]$config.guardTask
    $ClientTask = [string]$config.clientTask
  } catch { }
}

foreach ($task in @($GuardTask, $ClientTask)) {
  try {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction Stop
    Write-Output ('removed task: ' + $task)
  } catch {
    Write-Output ('task not removed (may not exist): ' + $task)
  }
}

$pidPath = Join-Path $StateDir 'guard\guard.pid'
if (Test-Path -LiteralPath $pidPath) {
  $oldPid = 0
  try { [int]::TryParse(([IO.File]::ReadAllText($pidPath)).Trim(), [ref]$oldPid) | Out-Null } catch { }
  if ($oldPid -gt 4) {
    $oldProc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $oldPid) -ErrorAction SilentlyContinue
    if ($oldProc -ne $null -and $oldProc.Name -eq 'powershell.exe' -and ([string]$oldProc.CommandLine) -match 'guard\.ps1') {
      try { Stop-Process -Id $oldPid -Force -ErrorAction Stop; Write-Output ('stopped guard pid=' + $oldPid) } catch { }
    }
  }
}

Write-Output ('state kept at ' + $StateDir + ' (backups, logs and config). Delete it manually if you no longer need it.')
exit 0
