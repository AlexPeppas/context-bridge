# Starts what this machine needs, in its own windows: the hub and tunnel on the main PC, or the tunnel on a devbox.
# Does nothing for parts that already run. Use it after a reboot.
#
#   powershell -ExecutionPolicy Bypass -File .\start.ps1
param([switch]$RestartHub, [switch]$RestartTunnel) # install.ps1 uses these after replacing the program or the tunnel, or when the hub does not answer
$ErrorActionPreference = 'Stop'
$onWindows = $env:OS -eq 'Windows_NT'
$dir = Join-Path $HOME '.context-bridge'
# A test folder set in this window must not send the program elsewhere than these scripts.
$env:CONTEXT_BRIDGE_HOME = $null

# The process this script started earlier. The start time tells it apart from a later process with the same id.
function Get-Started([string]$part) {
  $file = Join-Path $dir "$part.pid"
  if (-not (Test-Path $file)) { return $null }
  $id, $started = [IO.File]::ReadAllText($file).Split(' ')
  $p = Get-Process -Id ([int]$id) -ErrorAction SilentlyContinue
  if ($p -and [Math]::Abs($p.StartTime.Ticks - [long]$started) -lt 20000000) { return $p } # within 2 seconds
}
function Start-Part([string]$part, [string]$program, [string[]]$arguments, [switch]$Minimized) {
  if (Get-Started $part) { Write-Host "$part is already running."; return }
  $options = @{ FilePath = (Get-Command $program -CommandType Application | Select-Object -First 1).Source; ArgumentList = $arguments; PassThru = $true }
  if ($onWindows -and $Minimized) { $options.WindowStyle = 'Minimized' }
  if (-not $onWindows) { # for tests: a program that keeps this script's output open would hang whoever is reading it
    $options.RedirectStandardOutput = Join-Path $dir "$part.log"
    $options.RedirectStandardError = Join-Path $dir "$part.err.log"
  }
  $p = Start-Process @options
  [IO.File]::WriteAllText((Join-Path $dir "$part.pid"), "$($p.Id) $($p.StartTime.Ticks)")
  Write-Host "Started $part."
}

if (Test-Path (Join-Path $dir 'config.json')) {
  $config = [IO.File]::ReadAllText((Join-Path $dir 'config.json')) | ConvertFrom-Json
  if (-not $config.tunnel) { throw 'Run install.ps1 main first.' }
  foreach ($part in @(if ($RestartHub) { 'hub' }; if ($RestartTunnel) { 'tunnel' })) {
    $running = Get-Started $part
    if ($running) { Stop-Process -InputObject $running -Force; $running.WaitForExit() }
  }
  # Approvals are typed in the hub window, so it opens normally.
  Start-Part 'hub' (Join-Path (Join-Path $dir 'bin') $(if ($onWindows) { 'bridge.exe' } else { 'bridge' })) @('hub')
  Start-Part 'tunnel' 'devtunnel' @('host', $config.tunnel) -Minimized
} elseif (Test-Path (Join-Path $dir 'devbox.json')) {
  $config = [IO.File]::ReadAllText((Join-Path $dir 'devbox.json')) | ConvertFrom-Json
  Start-Part 'tunnel' 'devtunnel' @('connect', $config.tunnel) -Minimized
} else {
  throw 'The bridge is not installed here yet. See INSTALL.md.'
}
