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
# A test folder set in this window must not send the program elsewhere than these scripts.
$env:CONTEXT_BRIDGE_HOME = $null
$curl = if ($onWindows) { 'curl.exe' } else { 'curl' }
$bridge = Join-Path (Join-Path $home_ 'bin') $(if ($onWindows) { 'bridge.exe' } else { 'bridge' })
$blocked = Join-Path (Join-Path $home_ 'bin') 'blocked.txt'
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
  $r = Invoke-Tool $bridge $arguments
  if ($r.Code) { throw "bridge $($arguments[0]) failed: $($r.Text)" }
  return $r.Text
}

# What the program says its version is, or an error when it does not run.
function Get-BridgeVersion([string]$program) {
  if (-not (Test-Path $program)) { throw 'The file is gone. Security software may have removed it.' }
  $r = Invoke-Tool $program @('--version')
  if ($r.Code) { throw "It ended with code $($r.Code). $($r.Text)" }
  return $r.Text
}

# Downloads the program that GitHub built from the main branch. It is on the "bin" branch, so Git's own sign-in is
# enough to fetch it. Returns its path.
function Get-NewBridge {
  $dir = Split-Path $bridge
  New-Item -ItemType Directory -Force $dir | Out-Null
  $asset = if ($onWindows) { 'bridge-windows-x64.exe' } elseif ($IsMacOS) { 'bridge-macos-arm64' } else { 'bridge-linux-x64' }
  $zip, $new = (Join-Path $dir 'new.zip'), (Join-Path $dir $asset)
  $r = Invoke-Tool 'git' @('-C', $PSScriptRoot, 'fetch', '--quiet', '--depth', '1', 'origin', 'bin')
  if (-not $r.Code) { $r = Invoke-Tool 'git' @('-C', $PSScriptRoot, 'archive', '--format=zip', '-o', $zip, 'FETCH_HEAD', $asset) }
  if ($r.Code) { throw "Could not fetch the bridge program: $($r.Text)" }
  Remove-Item $new -ErrorAction SilentlyContinue
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  try { [IO.Compression.ZipFile]::ExtractToDirectory($zip, $dir) } catch { Write-Host "$_" } # the version check reports it
  Remove-Item $zip -ErrorAction SilentlyContinue
  if (-not $onWindows) { chmod +x $new }
  return $new
}

# Puts the program that matches this clone in place, and returns whether it changed. When that program is blocked or
# not available, a working older one stays. A blocked version is not tried again, so security software is left alone.
function Install-Bridge {
  $version = [regex]::Match([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Cargo.toml')), '(?m)^version = "([^"]+)"').Groups[1].Value
  $old = $null
  if (Test-Path $bridge) { try { $old = Get-BridgeVersion $bridge } catch { Write-Host "The installed bridge program does not run: $_" } }
  if ($old -eq "bridge $version") { return $false }
  if ($old -and (Test-Path $blocked) -and [IO.File]::ReadAllText($blocked).Trim() -eq $version) {
    Write-Host "Version $version was blocked on this PC before, so it keeps $old. To try again after it is allowed, delete $blocked"
    return $false
  }
  try { $new = Get-NewBridge } catch {
    if (-not $old) { throw }
    Write-Host "$_`nThis PC keeps $old for now."
    return $false
  }
  try { $found = Get-BridgeVersion $new } catch {
    Remove-Item $new -ErrorAction SilentlyContinue
    if ($old) {
      [IO.File]::WriteAllText($blocked, $version)
      Write-Host "This PC did not let version $version run, so it keeps $old. Leave the block in place and ask IT whether the program can be allowed.`n$_"
      return $false
    }
    Stop-ForPerson "This PC did not let the bridge program run: $new`nIt is not signed, so a company policy may block it. Ask whether it can be allowed. INSTALL.md says what to do otherwise.`n$_"
  }
  if ($found -ne "bridge $version") {
    Remove-Item $new
    if ($old) {
      Write-Host "Version $version is not published yet, so this PC keeps $old for now. Run this again later to update."
      return $false
    }
    Stop-ForPerson "The program for version $version is not published. Run `"git pull`" here. If that changes nothing, GitHub may still be building it: wait 10 minutes. Then run this again:`n  $self"
  }
  # Windows cannot overwrite a running program, but it can rename one.
  if (Test-Path $bridge) { Move-Item $bridge "$bridge.old" -Force }
  Move-Item $new $bridge
  Write-Host "Bridge program $version installed."
  return $true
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
    Stop-ForPerson "Sign in to Dev Tunnels by running this, with the same GitHub account on every machine:`n  devtunnel user login -g`nThen run this again:`n  $self$(if ($Invite) { " -Invite $Invite" })"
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
  if (Test-Path (Join-Path $home_ 'devbox.json')) { throw "This machine is set up as a devbox ($home_\devbox.json). Remove that file to make it the main PC." }
  $changed = Install-Bridge
  $newTunnel = $false
  Install-DevTunnel

  if (-not (Test-Path (Join-Path $home_ 'config.json'))) {
    Invoke-Bridge @('init', '--port', "$Port") | Out-Null
    Write-Host 'Bridge created.'
  }
  $status = Invoke-Bridge @('status', '--json') | ConvertFrom-Json
  $Port = $status.port

  $tunnel = $old = $status.tunnel
  if (-not $tunnel -or (Invoke-Tool 'devtunnel' @('show', $tunnel)).Code) {
    # An expired tunnel is created again under the same name, so devboxes keep working.
    $id = if ($tunnel) { $tunnel.Split('.')[0] } else { 'context-bridge-' + [guid]::NewGuid().ToString('N').Substring(0, 8) }
    $r = Invoke-Tool 'devtunnel' @('create', $id)
    if ($r.Code -and $old) {
      # Another account still has the name, for example after a change from a Microsoft to a GitHub sign-in.
      $id = 'context-bridge-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
      $r = Invoke-Tool 'devtunnel' @('create', $id)
    }
    if ($r.Code) { throw "devtunnel create failed: $($r.Text)" }
    # The service may add a region to the name, such as "name.usw2".
    $tunnel = [regex]::Match($r.Text, [regex]::Escape($id) + '(\.[a-z0-9]+)?').Value
    if (-not $tunnel) { $tunnel = $id }
    $r = Invoke-Tool 'devtunnel' @('port', 'create', $tunnel, '-p', "$Port", '--protocol', 'http')
    if ($r.Code) { throw "devtunnel port create failed: $($r.Text)" }
    Invoke-Bridge @('set-tunnel', $tunnel) | Out-Null
    Write-Host "Private tunnel created: $tunnel"
    $newTunnel = $true
  }

  $answer = Get-HubStatus @() # a hub says 401 to a request without a token, and 000 means that nothing answers
  if ($answer -notin '401', '000') { throw "Another program answers on port $Port. Close it, then run this again." }
  & (Join-Path $PSScriptRoot 'start.ps1') -RestartHub:($changed -or $answer -eq '000') -RestartTunnel:$newTunnel
  try { Wait-Hub 'The hub did not start. Run ".\bridge hub" to see why.' } catch {
    # Security software can also stop a program after its first start. Go back to the one that worked.
    if (-not $changed -or -not (Test-Path "$bridge.old")) { throw }
    [IO.File]::WriteAllText($blocked, [regex]::Match([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Cargo.toml')), '(?m)^version = "([^"]+)"').Groups[1].Value)
    Move-Item "$bridge.old" $bridge -Force
    Write-Host "The new program did not keep running, so this PC goes back to $(Get-BridgeVersion $bridge)."
    & (Join-Path $PSScriptRoot 'start.ps1') -RestartHub
    Wait-Hub 'The hub did not start. Run ".\bridge hub" to see why.'
  }

  $token = $null
  if (-not $NewToken -and (Test-Joined)) { $token = [regex]::Match([IO.File]::ReadAllText((Join-Path $home_ 'curl.txt')), 'Bearer ([^"\s]+)').Groups[1].Value }
  if (-not $token) { $token = (Invoke-Bridge @('add-machine', $status.main, '--json') | ConvertFrom-Json).token }
  Remove-Item (Join-Path (Join-Path $home_ 'setup') "$($status.main).ps1") -ErrorAction SilentlyContinue
  & (Join-Path $PSScriptRoot 'connect.ps1') -Name $status.main -Token $token -Port $Port

  if ($NewToken) { Write-Host 'The main PC has a new token, and the old one no longer works. Restart open agent sessions on this PC.' }
  if ($old -and $tunnel -ne $old) { Write-Host "The tunnel changed from $old to $tunnel. On each devbox, signed in with the same account, run install.ps1 devbox with a new invite; it keeps its access." }
  Write-Host "`nREADY: the main PC is set up. Keep the hub and tunnel windows open."
  Write-Host 'Next, make an invite for each devbox:  .\bridge invite devbox-1'
  Write-Host 'Share a folder with it:                .\bridge share notes <folder> --machines devbox-1'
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
  Stop-ForPerson 'Run ".\bridge invite <name>" on the main PC and use the command it prints.'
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
  if (-not $Invite) { Stop-ForPerson 'This devbox no longer has access. Run ".\bridge invite <name>" on the main PC and use the command it prints.' }
  $r = Invoke-Tool $curl @('-s', '-S', '-m', '15', '--noproxy', '127.0.0.1', '--fail-with-body', '-d', $code, "http://127.0.0.1:$Port/join")
  if ($r.Code) { Stop-ForPerson "The main PC did not accept the invite. $($r.Text)`nRun `".\bridge invite <name>`" there and use the command it prints." }
  $joined = $r.Text | ConvertFrom-Json
  $name, $token = $joined.machine, $joined.token
  [IO.File]::WriteAllText($nameFile, $name)
}
& (Join-Path $PSScriptRoot 'connect.ps1') -Name $name -Token $token -Port $Port
Write-Host "`nREADY: $name is connected to the main PC. Restart open agent sessions so they see the bridge."
Write-Host 'After a reboot, run start.ps1 to reconnect.'
exit 0
