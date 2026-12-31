// One PowerShell body connects a machine's harnesses to the hub. It is used two ways:
// connect.ps1 (written by the build, takes the token as a parameter) and add-machine's per-machine script.
const BODY = `
$url = "http://127.0.0.1:$port"
$dir = Join-Path $HOME '.context-bridge'
New-Item -ItemType Directory -Force $dir | Out-Null
$curlFile = Join-Path $dir 'curl.txt'
# WriteAllText avoids the byte order mark that Windows PowerShell adds.
[IO.File]::WriteAllText($curlFile, "header = \`"Authorization: Bearer $token\`"\`nsilent\`nnoproxy = \`"127.0.0.1\`"\`n")

# Some versions of these commands print the header they were given, so their output is shown only on failure, without the token.
function Add-Server([string]$program, [string[]]$arguments) {
  $ErrorActionPreference = 'Continue'
  $text = (& $program @arguments 2>&1 | ForEach-Object { "$_" }) -join "\`n"
  if ($LASTEXITCODE) { throw "$program mcp add failed: $($text.Replace($token, '<token>'))" }
}

# Hooks run this to tell a running session about new items and findings that match its work.
$onWindows = $env:OS -eq 'Windows_NT'
$hook = '-f -m 3 -K "' + $curlFile.Replace('\\', '/') + '" --data-binary "@-" ' + $url + '/hook'
$hook = if ($onWindows) { "curl.exe $hook; exit 0" } else { "curl $hook || exit 0" }
# Windows PowerShell 5.1 otherwise writes some arrays as {"value": [...], "Count": n}.
Remove-TypeData System.Array -ErrorAction SilentlyContinue

$found = $false
if (Get-Command claude -ErrorAction SilentlyContinue) {
  $found = $true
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
  Write-Host 'Claude Code: connected, with notices and hints.'
}
if (Get-Command copilot -ErrorAction SilentlyContinue) {
  $found = $true
  $ErrorActionPreference = 'Continue'
  copilot mcp remove context-bridge 2>&1 | Out-Null
  $ErrorActionPreference = 'Stop'
  Add-Server 'copilot' @('mcp', 'add', '--transport', 'http', 'context-bridge', "$url/mcp", '--header', "Authorization: Bearer $token")

  $copilotDir = if ($env:COPILOT_HOME) { $env:COPILOT_HOME } else { Join-Path $HOME '.copilot' }
  $hooksDir = Join-Path $copilotDir 'hooks'
  New-Item -ItemType Directory -Force $hooksDir | Out-Null
  $entry = @{ type = 'command'; $(if ($onWindows) { 'powershell' } else { 'bash' }) = $hook; timeoutSec = 5 }
  $hooks = @{ version = 1; hooks = @{ sessionStart = @($entry); userPromptSubmitted = @($entry); postToolUse = @($entry) } }
  [IO.File]::WriteAllText((Join-Path $hooksDir 'context-bridge.json'), ($hooks | ConvertTo-Json -Depth 5))
  Write-Host 'Copilot CLI: connected, with notices and hints.'
}
if (Get-Command codex -ErrorAction SilentlyContinue) {
  $found = $true
  $ErrorActionPreference = 'Continue'
  codex mcp remove context-bridge 2>&1 | Out-Null
  $ErrorActionPreference = 'Stop'
  # "codex mcp add" can only name an environment variable for the token, so write the entry directly.
  $codexDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
  New-Item -ItemType Directory -Force $codexDir | Out-Null
  $codexFile = Join-Path $codexDir 'config.toml'
  $old = if (Test-Path $codexFile) { [IO.File]::ReadAllText($codexFile).TrimEnd() } else { '' }
  if ($old -match '(?m)^\\s*\\[mcp_servers\\.context-bridge') { throw "Could not replace the context-bridge entry in $codexFile. Remove it and run this again." }
  if ($old) { $old += "\`n\`n" }
  [IO.File]::WriteAllText($codexFile, $old + "[mcp_servers.context-bridge]\`nurl = \`"$url/mcp\`"\`nhttp_headers = { Authorization = \`"Bearer $token\`" }\`n")
  Write-Host 'Codex: connected.'
}
if (-not $found) { Write-Warning 'None of claude, copilot or codex is on PATH here. Install one, then run this again.' }

$code = & $(if ($env:OS -eq 'Windows_NT') { 'curl.exe' } else { 'curl' }) -K $curlFile -o $(if ($env:OS -eq 'Windows_NT') { 'NUL' } else { '/dev/null' }) -w '%{http_code}' -d '{}' "$url/hook"
if ($code -eq '200') { Write-Host "Hub reached. $name is ready." }
else { Write-Warning "Saved, but the hub did not answer (got $code). Check that the hub and the tunnel are running." }
`;

/**
 * Contains the machine's token, so it is meant to be run once and deleted.
 * tests/integration/box-template.ps1 finds and replaces the "$token = '...'" and "$port = ..." lines.
 */
export const setupScript = ({ name, token, port }) =>
  `# Context bridge setup for ${name}. Contains a secret token: delete this file after running it.
$ErrorActionPreference = 'Stop'
$name = '${name}'
$token = '${token}'
$port = ${port}
${BODY}`;

export const connectScript = () =>
  `# Generated from src/setup-script.js by "npm run build". Do not edit.
# Connects Claude Code, Copilot CLI and Codex on this machine to the hub. install.ps1 calls this.
param([Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][string]$Token, [Parameter(Mandatory)][int]$Port)
$ErrorActionPreference = 'Stop'
${BODY}`;
