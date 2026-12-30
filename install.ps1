# Installs the context bridge. Safe to run again: finished steps are skipped.
#
#   Main PC:  powershell -ExecutionPolicy Bypass -File .\install.ps1 main
#   Devbox:   powershell -ExecutionPolicy Bypass -File .\install.ps1 devbox -Invite <invite from the main PC>
#
# Exit codes: 0 ready. 3 a person has to do something first (the text after ACTION NEEDED says what). 1 failed.
param(
  [Parameter(Mandatory, Position = 0)][ValidateSet('main', 'devbox')][string]$Role,
  [string]$Invite,
  [int]$Port = 8787,
  [switch]$NewToken # main PC only: replaces its token, for example after it was shown to someone
)
$ErrorActionPreference = 'Stop'
$onWindows = $env:OS -eq 'Windows_NT'
$home_ = Join-Path $HOME '.context-bridge'
$curl = if ($onWindows) { 'curl.exe' } else { 'curl' }
$self = 'powershell -ExecutionPolicy Bypass -File .\install.ps1 ' + $Role

function Stop-ForPerson([string]$text) {
  Write-Host "`nACTION NEEDED: $text"
  exit 3
}

# Runs a program and returns its output and exit code. Windows PowerShell would otherwise treat stderr as an error.
function Invoke-Tool([string]$program, [string[]]$arguments) {
  $ErrorActionPreference = 'Continue'
  $text = (& $program @arguments 2>&1 | Out-String).Trim()
  return [pscustomobject]@{ Text = $text; Code = $LASTEXITCODE }
}

function Invoke-Bridge([string[]]$arguments) {
  $r = Invoke-Tool 'node' (@((Join-Path $PSScriptRoot 'bridge.mjs')) + $arguments)
  if ($r.Code) { throw "bridge $($arguments[0]) failed: $($r.Text)" }
  return $r.Text
}

function Update-Path {
  if (-not $onWindows) { return }
  $saved = 'Machine', 'User' | ForEach-Object { [Environment]::GetEnvironmentVariable('Path', $_) }
  $env:Path = (@($env:Path) + $saved | Where-Object { $_ }) -join ';'
}

function Install-DevTunnel {
  Update-Path
  if (-not (Get-Command devtunnel -ErrorAction SilentlyContinue)) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
      Write-Host 'Installing the devtunnel command with winget...'
      $r = Invoke-Tool 'winget' @('install', '--id', 'Microsoft.devtunnel', '--exact', '--silent', '--accept-source-agreements', '--accept-package-agreements')
      Update-Path
    }
    if (-not (Get-Command devtunnel -ErrorAction SilentlyContinue)) {
      Stop-ForPerson "Install the devtunnel command (https://learn.microsoft.com/azure/developer/dev-tunnels/get-started), open a new terminal, and run this again.`n$($r.Text)"
    }
  }
  $r = Invoke-Tool 'devtunnel' @('user', 'show')
  if ($r.Code -or $r.Text -notmatch '(?i)\blogged in\b' -or $r.Text -match '(?i)not logged in|expired') {
    Stop-ForPerson "Sign in to Dev Tunnels by running this, with the same account on every machine:`n  devtunnel user login`nThen run this again:`n  $self$(if ($Invite) { " -Invite $Invite" })"
  }
  Write-Host 'Dev Tunnels: signed in.'
}

# The HTTP status for a request to the hub, or 000 when nothing answers.
function Get-HubStatus([string[]]$extra) {
  $r = Invoke-Tool $curl (@('-s', '-m', '5', '--noproxy', '127.0.0.1', '-o', $(if ($onWindows) { 'NUL' } else { '/dev/null' }), '-w', '%{http_code}') + $extra + "http://127.0.0.1:$Port/hook")
  return $r.Text
}
function Test-Joined {
  $file = Join-Path $home_ 'curl.txt'
  return (Test-Path $file) -and (Get-HubStatus @('-K', $file, '-d', '{}')) -eq '200'
}
function Wait-Hub([string]$otherwise) {
  foreach ($i in 1..30) {
    if ((Get-HubStatus @()) -eq '401') { return }
    Start-Sleep 1
  }
  throw $otherwise
}

if ($Role -eq 'main') {
  $node = if (Get-Command node -ErrorAction SilentlyContinue) { (Invoke-Tool 'node' @('--version')).Text -replace '^v' } else { $null }
  if (-not $node -or [version]($node -replace '-.*') -lt [version]'22.13') {
    Stop-ForPerson "Install Node.js 22.13 or later, open a new terminal, and run this again:`n  winget install OpenJS.NodeJS.LTS`nFound: $(if ($node) { $node } else { 'none' })"
  }
  if (Test-Path (Join-Path $home_ 'devbox.json')) { throw "This machine is set up as a devbox ($home_\devbox.json). Remove that file to make it the main PC." }
  Install-DevTunnel

  if (-not (Test-Path (Join-Path $home_ 'config.json'))) {
    Invoke-Bridge @('init', '--port', "$Port") | Out-Null
    Write-Host 'Bridge created.'
  }
  $status = Invoke-Bridge @('status', '--json') | ConvertFrom-Json
  $Port = $status.port

  $tunnel = $status.tunnel
  if (-not $tunnel -or (Invoke-Tool 'devtunnel' @('show', $tunnel)).Code) {
    # An expired tunnel is created again under the same name, so devboxes keep working.
    $id = if ($tunnel) { $tunnel.Split('.')[0] } else { 'context-bridge-' + [guid]::NewGuid().ToString('N').Substring(0, 8) }
    $r = Invoke-Tool 'devtunnel' @('create', $id)
    if ($r.Code) { throw "devtunnel create failed: $($r.Text)" }
    # The service may add a region to the name, such as "name.usw2".
    $tunnel = [regex]::Match($r.Text, [regex]::Escape($id) + '(\.[a-z0-9]+)?').Value
    if (-not $tunnel) { $tunnel = $id }
    $r = Invoke-Tool 'devtunnel' @('port', 'create', $tunnel, '-p', "$Port", '--protocol', 'http')
    if ($r.Code) { throw "devtunnel port create failed: $($r.Text)" }
    Invoke-Bridge @('set-tunnel', $tunnel) | Out-Null
    Write-Host "Private tunnel created: $tunnel"
  }

  & (Join-Path $PSScriptRoot 'start.ps1')
  Wait-Hub 'The hub did not start. Run "node bridge.mjs hub" to see why.'

  $token = $null
  if (-not $NewToken -and (Test-Joined)) { $token = [regex]::Match([IO.File]::ReadAllText((Join-Path $home_ 'curl.txt')), 'Bearer ([^"\s]+)').Groups[1].Value }
  if (-not $token) { $token = (Invoke-Bridge @('add-machine', $status.main, '--json') | ConvertFrom-Json).token }
  Remove-Item (Join-Path (Join-Path $home_ 'setup') "$($status.main).ps1") -ErrorAction SilentlyContinue
  & (Join-Path $PSScriptRoot 'connect.ps1') -Name $status.main -Token $token -Port $Port

  if ($NewToken) { Write-Host 'The main PC has a new token, and the old one no longer works. Restart open agent sessions on this PC.' }
  Write-Host "`nREADY: the main PC is set up. Keep the hub and tunnel windows open."
  Write-Host 'Next, make an invite for each devbox:  node bridge.mjs invite devbox-1'
  Write-Host 'Share a folder with it:                node bridge.mjs share notes <folder> --machines devbox-1'
  exit 0
}

# ---- devbox ----
if ($NewToken) { throw '-NewToken is for the main PC. For a devbox, revoke it on the main PC and make a new invite.' }
if (Test-Path (Join-Path $home_ 'config.json')) { throw 'This machine is the main PC. Run the devbox install on a devbox.' }
$settings = Join-Path $home_ 'devbox.json'
if ($Invite) {
  if ($Invite -notmatch '^([A-Za-z0-9-]+)@([A-Za-z0-9][A-Za-z0-9.-]+):(\d+)$') { throw 'That invite is not complete. Copy the whole text after -Invite.' }
  $code, $tunnel, $Port = $Matches[1], $Matches[2], [int]$Matches[3]
} elseif (Test-Path $settings) {
  $saved = [IO.File]::ReadAllText($settings) | ConvertFrom-Json
  $tunnel, $Port = $saved.tunnel, [int]$saved.port
} else {
  Stop-ForPerson 'Run "node bridge.mjs invite <name>" on the main PC and use the command it prints.'
}
Install-DevTunnel

New-Item -ItemType Directory -Force $home_ | Out-Null
[IO.File]::WriteAllText($settings, (@{ tunnel = $tunnel; port = $Port } | ConvertTo-Json))
& (Join-Path $PSScriptRoot 'start.ps1')
Wait-Hub "The main PC did not answer through the tunnel. Check that it is awake, that its hub and tunnel windows are open, and that both machines use the same Dev Tunnels account. To see the tunnel's own messages, run: devtunnel connect $tunnel"
Write-Host 'Main PC reached through the tunnel.'

$nameFile = Join-Path $home_ 'name.txt'
if ((Test-Joined) -and (Test-Path $nameFile)) {
  # Already joined: keep the token, and connect any harness installed since.
  $name = [IO.File]::ReadAllText($nameFile).Trim()
  $token = [regex]::Match([IO.File]::ReadAllText((Join-Path $home_ 'curl.txt')), 'Bearer ([^"\s]+)').Groups[1].Value
} else {
  if (-not $Invite) { Stop-ForPerson 'This devbox no longer has access. Run "node bridge.mjs invite <name>" on the main PC and use the command it prints.' }
  $r = Invoke-Tool $curl @('-s', '-S', '-m', '15', '--noproxy', '127.0.0.1', '--fail-with-body', '-d', $code, "http://127.0.0.1:$Port/join")
  if ($r.Code) { Stop-ForPerson "The main PC did not accept the invite. $($r.Text)`nRun `"node bridge.mjs invite <name>`" there and use the command it prints." }
  $joined = $r.Text | ConvertFrom-Json
  $name, $token = $joined.machine, $joined.token
  [IO.File]::WriteAllText($nameFile, $name)
}
& (Join-Path $PSScriptRoot 'connect.ps1') -Name $name -Token $token -Port $Port
Write-Host "`nREADY: $name is connected to the main PC. Restart open agent sessions so they see the bridge."
Write-Host 'After a reboot, run start.ps1 to reconnect.'
exit 0
