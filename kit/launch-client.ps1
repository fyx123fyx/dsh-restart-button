#requires -Version 5.1
<#
  Launch DSH Desktop for the restart guard.
  Started only by the scheduled task named in config.json, through launch-client.vbs, so it runs
  hidden and is independent of the process that is being restarted.
#>
[CmdletBinding()]
param(
  [string]$ConfigPath = ''
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($ConfigPath)) { $ConfigPath = Join-Path $PSScriptRoot 'config.json' }
$logPath = Join-Path $PSScriptRoot 'launch.log'
function Write-LaunchLog([string]$message) {
  try { Add-Content -LiteralPath $logPath -Value ('[' + [DateTimeOffset]::Now.ToString('o') + '] ' + $message) -Encoding UTF8 } catch { }
}
try {
  if (-not (Test-Path -LiteralPath $ConfigPath)) { throw ('missing config: ' + $ConfigPath) }
  $config = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($ConfigPath))
  $ClientExe = [string]$config.clientExe
  Write-LaunchLog ('launch requested exe=' + $ClientExe)
  if (-not (Test-Path -LiteralPath $ClientExe)) { throw ('client executable not found: ' + $ClientExe) }
  $workingDirectory = Split-Path -Parent $ClientExe
  $process = Start-Process -FilePath $ClientExe -WorkingDirectory $workingDirectory -WindowStyle Normal -PassThru
  Write-LaunchLog ('launched pid=' + $process.Id)
} catch {
  Write-LaunchLog ('launch failed: ' + $_.Exception.Message)
  exit 1
}
