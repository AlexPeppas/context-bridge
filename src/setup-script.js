// The PowerShell file that connects one machine. It contains that machine's token.
export function setupScript({ name, token, port }) {
  return `# Context bridge setup for ${name}. Contains a secret token: delete this file after running it.
$ErrorActionPreference = 'Stop'
$url = 'http://127.0.0.1:${port}'
$token = '${token}'
$dir = Join-Path $HOME '.context-bridge'
New-Item -ItemType Directory -Force $dir | Out-Null
$curlFile = Join-Path $dir 'curl.txt'
# WriteAllText avoids the byte order mark that Windows PowerShell adds.
[IO.File]::WriteAllText($curlFile, "header = \`"Authorization: Bearer $token\`"\`nsilent\`nnoproxy = \`"127.0.0.1\`"\`n")

$found = $false
if (Get-Command claude -ErrorAction SilentlyContinue) {
  $found = $true
  $ErrorActionPreference = 'Continue'
  claude mcp remove --scope user context-bridge 2>&1 | Out-Null
  $ErrorActionPreference = 'Stop'
  claude mcp add --transport http --scope user context-bridge "$url/mcp" --header "Authorization: Bearer $token"
  if ($LASTEXITCODE) { throw 'claude mcp add failed' }

  # Hooks tell a running Claude session when something new arrives.
  $claudeDir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
  New-Item -ItemType Directory -Force $claudeDir | Out-Null
  $file = Join-Path $claudeDir 'settings.json'
  # Windows PowerShell 5.1 otherwise writes some arrays as {"value": [...], "Count": n}.
  Remove-TypeData System.Array -ErrorAction SilentlyContinue
  $settings = [pscustomobject]@{}
  if (Test-Path $file) {
    Copy-Item $file "$file.before-context-bridge" -Force
    $settings = [IO.File]::ReadAllText($file) | ConvertFrom-Json
  }
  if (-not $settings.hooks) { $settings | Add-Member hooks ([pscustomobject]@{}) -Force }
  $exe = if ($env:OS -eq 'Windows_NT') { 'curl.exe' } else { 'curl' }
  $command = $exe + ' -m 3 -K "' + $curlFile.Replace('\\', '/') + '" --data-binary @- ' + $url + '/hook || exit 0'
  if ($env:OS -eq 'Windows_NT') { $command = $command.Replace(' || exit 0', '; exit 0') }
  foreach ($event in 'SessionStart', 'UserPromptSubmit', 'PostToolUse') {
    $keep = @($settings.hooks.$event | Where-Object { $_ -and -not (($_ | ConvertTo-Json -Depth 20) -like '*.context-bridge/curl.txt*') })
    $entry = [pscustomobject]@{ hooks = @([pscustomobject]@{ type = 'command'; command = $command; timeout = 5 }) }
    $settings.hooks | Add-Member $event @($keep + $entry) -Force
  }
  [IO.File]::WriteAllText($file, ($settings | ConvertTo-Json -Depth 50))
  Write-Host 'Claude Code: connected, with new-item notices.'
}
if (Get-Command copilot -ErrorAction SilentlyContinue) {
  $found = $true
  $ErrorActionPreference = 'Continue'
  copilot mcp remove context-bridge 2>&1 | Out-Null
  $ErrorActionPreference = 'Stop'
  copilot mcp add --transport http context-bridge "$url/mcp" --header "Authorization: Bearer $token"
  if ($LASTEXITCODE) { throw 'copilot mcp add failed' }
  Write-Host 'Copilot CLI: connected.'
}
if (-not $found) { Write-Warning 'Neither claude nor copilot is on PATH here.' }

$code = & $(if ($env:OS -eq 'Windows_NT') { 'curl.exe' } else { 'curl' }) -K $curlFile -o $(if ($env:OS -eq 'Windows_NT') { 'NUL' } else { '/dev/null' }) -w '%{http_code}' -d '{}' "$url/hook"
if ($code -eq '200') { Write-Host 'Hub reached. ${name} is ready.' }
else { Write-Warning "Saved, but the hub did not answer (got $code). Check that the hub and the tunnel are running." }
`;
}
