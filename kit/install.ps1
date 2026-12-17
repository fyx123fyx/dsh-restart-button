#requires -Version 5.1
<#
  Register the two per-user scheduled tasks used by dsh-restart-button and start the guard.

  - "<guardTask>"  runs guard\start-guard.vbs hidden, so the guard is never a child of the
    client and survives the client shutdown.
  - "<clientTask>" runs launch-client.vbs hidden; this is the only launch path the guard uses.

  Task names, the Desktop executable and the port come from <StateDir>\config.json, which the
  plugin writes. Both tasks use the current interactive user and no stored password, so no
  administrator rights are required. The plugin runs this script automatically when needed; it
  can also be run by hand: powershell -ExecutionPolicy Bypass -File <StateDir>\install.ps1
#>
[CmdletBinding()]
param(
  [string]$StateDir = (Join-Path $env:USERPROFILE '.dsh\restart-kit')
)

$ErrorActionPreference = 'Stop'
$StateDir = [IO.Path]::GetFullPath($StateDir)
$configPath = Join-Path $StateDir 'config.json'
if (-not (Test-Path -LiteralPath $configPath)) { throw ('missing config: ' + $configPath) }
$config = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($configPath))
$GuardTask = [string]$config.guardTask
$ClientTask = [string]$config.clientTask
$guardVbs = Join-Path $StateDir 'guard\start-guard.vbs'
$clientVbs = Join-Path $StateDir 'launch-client.vbs'
$guardPs = Join-Path $StateDir 'guard\guard.ps1'
$installPs = Join-Path $StateDir 'install.ps1'
$launchPs = Join-Path $StateDir 'launch-client.ps1'
foreach ($required in @($guardVbs, $clientVbs, $guardPs, $installPs, $launchPs)) {
  if (-not (Test-Path -LiteralPath $required)) { throw ('missing kit file: ' + $required) }
}

# Stop a guard left over from a previous kit version so the new script takes effect. This never
# touches the client. The pid is only trusted when its command line is our guard.ps1.
$pidPath = Join-Path $StateDir 'guard\guard.pid'
if (Test-Path -LiteralPath $pidPath) {
  $oldPid = 0
  try { [int]::TryParse(([IO.File]::ReadAllText($pidPath)).Trim(), [ref]$oldPid) | Out-Null } catch { }
  if ($oldPid -gt 4) {
    $oldProc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $oldPid) -ErrorAction SilentlyContinue
    if ($oldProc -ne $null -and $oldProc.Name -eq 'powershell.exe' -and ([string]$oldProc.CommandLine) -match 'guard\.ps1') {
      try { Stop-Process -Id $oldPid -Force -ErrorAction Stop; Write-Output ('stopped previous guard pid=' + $oldPid) } catch { }
      for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 100
        if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { break }
      }
    }
  }
}

$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -LogonType Interactive -UserId $user
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances Parallel -ExecutionTimeLimit ([TimeSpan]::Zero)
$settings.Hidden = $true

$guardAction = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $guardVbs + '"')
$clientAction = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $clientVbs + '"')
Register-ScheduledTask -TaskName $GuardTask -Action $guardAction -Principal $principal -Settings $settings -Description 'Loopback guard for the DSH one-click client restart.' -Force | Out-Null
Register-ScheduledTask -TaskName $ClientTask -Action $clientAction -Principal $principal -Settings $settings -Description 'Hidden single launch path for the DSH Desktop client.' -Force | Out-Null

Write-Output ('principal=' + $user)
Write-Output ('stateDir=' + $StateDir)
Write-Output ('guardTask=' + $GuardTask)
Write-Output ('clientTask=' + $ClientTask)

# Start the guard through its task and wait until it answers /health with the stored token.
$tokenPath = Join-Path $StateDir 'guard\token.txt'
$healthOk = $false
for ($round = 0; $round -lt 2 -and -not $healthOk; $round++) {
  $runOutput = (& schtasks.exe /Run /TN $GuardTask 2>&1 | Out-String).Trim()
  Write-Output ('startGuard round=' + $round + ' exit=' + $LASTEXITCODE + ' output=' + ($runOutput -replace "`r?`n", ' '))
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 250
    if (-not (Test-Path -LiteralPath $tokenPath)) { continue }
    $token = ([IO.File]::ReadAllText($tokenPath)).Trim()
    if ($token -notmatch '^[a-f0-9]{64}$') { continue }
    try {
      $response = Invoke-WebRequest -Uri ('http://' + $config.listenAddress + ':' + $config.port + '/health') -Method GET -Headers @{ 'x-restart-token' = $token } -UseBasicParsing -TimeoutSec 2
      if ($response.StatusCode -eq 200) { $healthOk = $true; break }
    } catch { }
  }
}
Write-Output ('guardHealth=' + $healthOk)
if (-not $healthOk) {
  Write-Output ('guard did not answer /health; inspect ' + (Join-Path $StateDir 'guard\guard.log'))
  exit 1
}
exit 0
