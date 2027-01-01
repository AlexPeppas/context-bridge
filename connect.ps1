# Connects Claude Code, Copilot and Codex on this machine to the hub. install.ps1 calls this.
# The bridge program also embeds this file: "bridge add-machine" writes a copy with the param line filled in.
param([Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][string]$Token, [Parameter(Mandatory)][int]$Port)
$ErrorActionPreference = 'Stop'

$url = "http://127.0.0.1:$port"
$dir = Join-Path $HOME '.context-bridge'
New-Item -ItemType Directory -Force $dir | Out-Null
$curlFile = Join-Path $dir 'curl.txt'
# WriteAllText avoids the byte order mark that Windows PowerShell adds.
[IO.File]::WriteAllText($curlFile, "header = `"Authorization: Bearer $token`"`nsilent`nnoproxy = `"127.0.0.1`"`n")

# Some versions of these commands print the header they were given, so their output is shown only on failure, without the token.
function Add-Server([string]$program, [string[]]$arguments) {
  $ErrorActionPreference = 'Continue'
  $text = (& $program @arguments 2>&1 | ForEach-Object { "$_" }) -join "`n"
  if ($LASTEXITCODE) { throw "$program mcp add failed: $($text.Replace($token, '<token>'))" }
}

# Hooks run this to tell a running session about new items and findings that match its work.
$onWindows = $env:OS -eq 'Windows_NT'
$hook = '-f -m 3 -K "' + $curlFile.Replace('\', '/') + '" --data-binary "@-" ' + $url + '/hook'
$hook = if ($onWindows) { "curl.exe $hook; exit 0" } else { "curl $hook || exit 0" }
# Windows PowerShell 5.1 otherwise writes some arrays as {"value": [...], "Count": n}.
Remove-TypeData System.Array -ErrorAction SilentlyContinue

# Connects one agent. A failure is reported without the token, and the other agents are still connected.
$connected = @()
$failed = @()
function Connect-Agent([string]$agent, [scriptblock]$steps) {
  try {
    & $steps
    $script:connected += $agent
    Write-Host "${agent}: connected."
  } catch {
    $script:failed += $agent
    Write-Warning "$agent was not connected: $("$_".Replace($token, '<token>'))"
  }
}

if (Get-Command claude -ErrorAction SilentlyContinue) {
  Connect-Agent 'Claude Code' {
    $ErrorActionPreference = 'Continue'
    claude mcp remove --scope user context-bridge 2>&1 | Out-Null
    $ErrorActionPreference = 'Stop'
    Add-Server 'claude' @('mcp', 'add', '--transport', 'http', '--scope', 'user', 'context-bridge', "$url/mcp", '--header', "Authorization: Bearer $token")

    $claudeDir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
    New-Item -ItemType Directory -Force $claudeDir | Out-Null
    $file = Join-Path $claudeDir 'settings.json'
    $settings = [pscustomobject]@{}
    if (Test-Path $file) {
      Copy-Item $file "$file.before-context-bridge" -Force
      $settings = [IO.File]::ReadAllText($file) | ConvertFrom-Json
    }
    if (-not $settings.hooks) { $settings | Add-Member hooks ([pscustomobject]@{}) -Force }
    foreach ($event in 'SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure') {
      $keep = @($settings.hooks.$event | Where-Object { $_ -and -not (($_ | ConvertTo-Json -Depth 20) -like '*.context-bridge/curl.txt*') })
      $entry = [pscustomobject]@{ hooks = @([pscustomobject]@{ type = 'command'; command = $hook; timeout = 5 }) }
      $settings.hooks | Add-Member $event @($keep + $entry) -Force
    }
    [IO.File]::WriteAllText($file, ($settings | ConvertTo-Json -Depth 50))
  }
}
# The Copilot app and the Copilot CLI read the same files. The app works without the CLI, and then "copilot" can be a
# launcher with nothing behind it, so these files are written directly.
$copilotDir = if ($env:COPILOT_HOME) { $env:COPILOT_HOME } else { Join-Path $HOME '.copilot' }
if ((Test-Path $copilotDir) -or (Get-Command copilot -ErrorAction SilentlyContinue)) {
  Connect-Agent 'Copilot' {
    $hooksDir = Join-Path $copilotDir 'hooks'
    New-Item -ItemType Directory -Force $hooksDir | Out-Null
    $file = Join-Path $copilotDir 'mcp-config.json'
    $config = $null
    if (Test-Path $file) {
      Copy-Item $file "$file.before-context-bridge" -Force
      $config = [IO.File]::ReadAllText($file) | ConvertFrom-Json
    }
    if (-not $config) { $config = [pscustomobject]@{} }
    if (-not $config.mcpServers) { $config | Add-Member mcpServers ([pscustomobject]@{}) -Force }
    $server = [pscustomobject]@{ type = 'http'; url = "$url/mcp"; headers = [pscustomobject]@{ Authorization = "Bearer $token" }; tools = @('*') }
    $config.mcpServers | Add-Member 'context-bridge' $server -Force
    [IO.File]::WriteAllText($file, ($config | ConvertTo-Json -Depth 50))

    $entry = @{ type = 'command'; $(if ($onWindows) { 'powershell' } else { 'bash' }) = $hook; timeoutSec = 5 }
    $hooks = @{ version = 1; hooks = @{ sessionStart = @($entry); userPromptSubmitted = @($entry); postToolUse = @($entry) } }
    [IO.File]::WriteAllText((Join-Path $hooksDir 'context-bridge.json'), ($hooks | ConvertTo-Json -Depth 5))
  }
}
if (Get-Command codex -ErrorAction SilentlyContinue) {
  Connect-Agent 'Codex' {
    $ErrorActionPreference = 'Continue'
    codex mcp remove context-bridge 2>&1 | Out-Null
    $ErrorActionPreference = 'Stop'
    # "codex mcp add" can only name an environment variable for the token, so write the entry directly.
    $codexDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
    New-Item -ItemType Directory -Force $codexDir | Out-Null
    $codexFile = Join-Path $codexDir 'config.toml'
    $old = if (Test-Path $codexFile) { [IO.File]::ReadAllText($codexFile).TrimEnd() } else { '' }
    if ($old -match '(?m)^\s*\[mcp_servers\.context-bridge') { throw "Could not replace the context-bridge entry in $codexFile. Remove it and run this again." }
    if ($old) { $old += "`n`n" }
    [IO.File]::WriteAllText($codexFile, $old + "[mcp_servers.context-bridge]`nurl = `"$url/mcp`"`nhttp_headers = { Authorization = `"Bearer $token`" }`n")
  }
}
if ($failed -and -not $connected) { throw "No agent was connected. See the warnings above, then run this again." }
if (-not $connected) { Write-Warning 'Found none of Claude Code, Copilot or Codex here. Install one, then run this again.' }

$code = & $(if ($env:OS -eq 'Windows_NT') { 'curl.exe' } else { 'curl' }) -K $curlFile -o $(if ($env:OS -eq 'Windows_NT') { 'NUL' } else { '/dev/null' }) -w '%{http_code}' -d '{}' "$url/hook"
if ($code -eq '200') { Write-Host "Hub reached. $name is ready." }
else { Write-Warning "Saved, but the hub did not answer (got $code). Check that the hub and the tunnel are running." }
