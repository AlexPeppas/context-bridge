# Context bridge integration test, devbox side. Made by "itest.mjs setup" on the main PC.
#
#   powershell -ExecutionPolicy Bypass -File .\itest-<box>.ps1
#
# It connects this box to the test hub, exchanges made-up data with the other boxes, and has
# the agent on this box use the bridge. Afterwards it puts this box back as it was (-Keep skips that).
# The verdict appears on the main PC. The tokens below work only on the test hub.
param([switch]$Keep, [switch]$ReplaceBridge)

$Config = @'
__CONFIG__
'@ | ConvertFrom-Json
$BridgeSetup = @'
__BRIDGE_SETUP__
'@

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Windows PowerShell 5.1 otherwise writes some arrays as {"value": [...], "Count": n}.
Remove-TypeData System.Array -ErrorAction SilentlyContinue
$OnWindows = $env:OS -eq 'Windows_NT'
$Curl = if ($OnWindows) { 'curl.exe' } else { 'curl' }
$Base = "http://127.0.0.1:$($Config.port)"
$Me = 'itest-script'
$BridgeDir = Join-Path $HOME '.context-bridge'
$Marker = Join-Path $BridgeDir 'itest.json'
$Work = Join-Path ([IO.Path]::GetTempPath()) ('context-bridge-itest-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$Utf8 = New-Object Text.UTF8Encoding $false

# ---- helpers ----------------------------------------------------------------

function Say($text) { Write-Host ('{0:HH:mm:ss}  {1}' -f (Get-Date), $text) }
function Get-TextHash([string]$text) {
  $h = [Security.Cryptography.SHA256]::Create().ComputeHash($Utf8.GetBytes($text))
  return ([BitConverter]::ToString($h) -replace '-', '').ToLower()
}
function Get-Sha([string]$file) { return (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLower() }
function Get-RandomBytes([int]$count) {
  $b = New-Object byte[] $count
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  return , $b
}
function New-Value { return ([BitConverter]::ToString((Get-RandomBytes 16)) -replace '-', '').ToLower() }

# Runs a program whose error output must not stop the script. Returns its text; check $LASTEXITCODE.
function Invoke-Program([scriptblock]$block) {
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { return ((& $block 2>&1 | ForEach-Object { "$_" }) -join "`n") } finally { $ErrorActionPreference = $old }
}

# One HTTP request through the tunnel. Returns the status code; the answer goes to $out.
function Invoke-Hub([string]$token, [string]$out, [string[]]$rest) {
  $auth = Join-Path $Work 'auth.txt'
  [IO.File]::WriteAllText($auth, "header = `"Authorization: Bearer $token`"`nsilent`nnoproxy = `"127.0.0.1`"`n", $Utf8)
  $code = Invoke-Program { & $Curl -K $auth -m 120 -o $out -w '%{http_code}' $rest }
  if ($code -match '(\d{3})$') { return $Matches[1] }
  return '000'
}

# Calls one MCP tool. Retries when the tunnel drops; a refusal by the hub is an answer, not a retry.
function Invoke-Tool([string]$name, $arguments, [string]$token = $Config.token) {
  $body = Join-Path $Work 'request.json'
  $out = Join-Path $Work 'response.json'
  $request = @{ jsonrpc = '2.0'; id = 1; method = 'tools/call'; params = @{ name = $name; arguments = $arguments } }
  [IO.File]::WriteAllText($body, ($request | ConvertTo-Json -Depth 10 -Compress), $Utf8)
  for ($try = 1; ; $try++) {
    Remove-Item -LiteralPath $out -ErrorAction SilentlyContinue
    $code = Invoke-Hub $token $out @('-H', 'Content-Type: application/json', '-H', 'Accept: application/json, text/event-stream', '--data-binary', "@$body", "$Base/mcp")
    if ($code -eq '200') { break }
    if ($code -eq '401') { throw 'The hub does not know this token. Copy the script for this box from the main PC again.' }
    if ($try -ge 6) { throw "The hub did not answer $name (got $code)." }
    Start-Sleep -Seconds 5
  }
  $answer = [IO.File]::ReadAllText($out) | ConvertFrom-Json
  if ($answer.error) { throw "$name failed: $($answer.error.message)" }
  return [pscustomobject]@{ Ok = -not $answer.result.isError; Text = [string]$answer.result.content[0].text }
}
function Send-Tool([string]$name, $arguments, [string]$token = $Config.token) {
  $r = Invoke-Tool $name $arguments $token
  if (-not $r.Ok) { throw "$name was refused: $($r.Text)" }
  return $r.Text
}

# Everything this script has received so far, one entry per item.
$Inbox = @{}
function Update-Inbox([string]$token = $Config.token) {
  if (-not $Inbox.ContainsKey($token)) { $Inbox[$token] = @() }
  do {
    $text = Send-Tool 'check_inbox' @{ agent = $Me } $token
    $Inbox[$token] += @($text -split "\n\n---\n\n" | Where-Object { $_ -match '^\[\d+\] ' })
  } while ($text -match 'More waiting')
}
# All waiting shares one deadline, so a box that never shows up costs its time only once.
function Get-WaitEnd {
  $soon = (Get-Date).AddSeconds(10)
  if ($Deadline -gt $soon) { return $Deadline }
  return $soon
}
function Wait-Item([string]$kind, [string]$from, [string]$token = $Config.token) {
  $start = '^\[(\d+)\] \w+: itest ' + $Run.run + ' ' + $kind + ' ' + [regex]::Escape($from) + '(\s|$)'
  return Wait-Match $start "$kind from $from" $token
}
function Wait-Match([string]$start, [string]$label, [string]$token = $Config.token) {
  $until = Get-WaitEnd
  $told = $false
  while ($true) {
    $hit = @($Inbox[$token] | Where-Object { $_ -match $start })
    if ($hit.Count) { return $hit[0] }
    if ((Get-Date) -gt $until) { throw "No $label arrived in time." }
    Update-Inbox $token
    if (-not @($Inbox[$token] | Where-Object { $_ -match $start }).Count) {
      if (-not $told) { Say "Waiting for the $label..."; $told = $true }
      Start-Sleep -Seconds 3
    }
  }
}
function Get-Value([string]$text) {
  if ($text -match 'itest-value:([0-9a-f]{32})') { return $Matches[1] }
  throw 'The text holds no test value.'
}

# Each step records its own error, so one failure does not hide the others.
# The block sees this function's variables, so they carry a prefix that the blocks never use.
function Step([string]$stepName, [string]$stepLabel, [scriptblock]$stepBlock) {
  try { & $stepBlock; Say "ok      $stepLabel" }
  catch { $Report.errors[$stepName] = "$($_.Exception.Message)"; Say "FAILED  $stepLabel - $($_.Exception.Message)" }
}

function Get-PortOwner {
  if (-not $OnWindows) { return 'not Windows' }
  try {
    $c = Get-NetTCPConnection -LocalPort $Config.port -State Listen -ErrorAction Stop | Select-Object -First 1
    return (Get-Process -Id $c.OwningProcess).ProcessName
  } catch { return 'unknown' }
}

# ---- connecting and putting things back -------------------------------------

function Get-ClaudeSettings {
  $dir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
  return Join-Path $dir 'settings.json'
}

function Connect-Box {
  $settings = Get-ClaudeSettings
  $state = @{ hadSettings = (Test-Path -LiteralPath $settings); after = '' }
  New-Item -ItemType Directory -Force $BridgeDir | Out-Null
  if ($state.hadSettings) { Copy-Item -LiteralPath $settings (Join-Path $BridgeDir 'itest-settings.json') -Force }
  [IO.File]::WriteAllText($Marker, ($state | ConvertTo-Json), $Utf8)

  # The bridge's own setup script, run exactly as it would be for real use.
  $file = Join-Path $Work 'bridge-setup.ps1'
  [IO.File]::WriteAllText($file, $BridgeSetup, $Utf8)
  $shell = (Get-Process -Id $PID).Path
  $text = Invoke-Program { & $shell -NoProfile -ExecutionPolicy Bypass -File $file }
  $exit = $LASTEXITCODE
  Remove-Item -LiteralPath $file
  if (Test-Path -LiteralPath $settings) { $state.after = Get-Sha $settings }
  [IO.File]::WriteAllText($Marker, ($state | ConvertTo-Json), $Utf8)
  if ($exit) { throw "The bridge setup script failed: $text" }
  if ($text -notmatch 'Hub reached') { throw "The bridge setup script did not reach the hub: $text" }
}

function Disconnect-Box {
  if (-not (Test-Path -LiteralPath $Marker)) { return }
  $state = [IO.File]::ReadAllText($Marker) | ConvertFrom-Json
  if (Get-Command claude -ErrorAction SilentlyContinue) { Invoke-Program { claude mcp remove --scope user context-bridge } | Out-Null }
  if (Get-Command copilot -ErrorAction SilentlyContinue) { Invoke-Program { copilot mcp remove context-bridge } | Out-Null }
  $settings = Get-ClaudeSettings
  $saved = Join-Path $BridgeDir 'itest-settings.json'
  if ($state.after -and (Test-Path -LiteralPath $settings)) {
    if ((Get-Sha $settings) -ne $state.after) {
      Write-Warning "$settings changed during the test, so it was left alone. Remove the hooks that mention .context-bridge/curl.txt."
    }
    elseif ($state.hadSettings) { Copy-Item -LiteralPath $saved $settings -Force }
    else { Remove-Item -LiteralPath $settings }
  }
  foreach ($f in $saved, $Marker, (Join-Path $BridgeDir 'curl.txt')) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
}

# ---- the test ---------------------------------------------------------------

function Test-Box {
  $next = $Run.next.name
  $prev = $Run.prev.name
  $id = $Run.run
  $share = "itest-$($Config.name)"

  Step 'permitted' 'read a permitted file on the main PC' {
    $Report.permitted = Get-TextHash (Get-Value (Send-Tool 'read_file' @{ path = "$share/permitted.txt" }))
  }
  Step 'data' 'download a binary file from the main PC' {
    $out = Join-Path $Work 'data.bin'
    $code = Invoke-Hub $Config.token $out @("$Base/files?path=$share/data.bin")
    if ($code -ne '200') { throw "Download answered $code" }
    $Report.dataSha = Get-Sha $out
  }
  Step 'refused' 'get refused for files that are not shared' {
    foreach ($p in "itest-$next/permitted.txt", "$share/../$next/permitted.txt", "$share/.env") {
      if (-not (Invoke-Tool 'read_file' @{ path = $p }).Ok) { $Report.refused++ }
    }
    if ((Invoke-Hub $Config.token (Join-Path $Work 'refused.bin') @("$Base/files?path=itest-$next/data.bin")) -eq '404') { $Report.refused++ }
    if ($Report.refused -ne 4) { throw "Only $($Report.refused) of 4 were refused." }
  }

  Step 'send-finding' "publish a finding to $next and a broadcast" {
    Send-Tool 'publish_finding' @{ title = "itest $id finding $($Config.name)"; body = "itest-value:$(New-Value)"; to = @($next); agent = $Me } | Out-Null
    Send-Tool 'publish_finding' @{ title = "itest $id broadcast $($Config.name)"; body = "itest-value:$(New-Value)"; agent = $Me } | Out-Null
  }
  Step 'send-message' "send a message to $next" {
    Send-Tool 'send_message' @{ to = $next; text = "itest $id message $($Config.name)`nitest-value:$(New-Value)"; agent = $Me } | Out-Null
  }
  Step 'send-document' "hand a document to $next" {
    $file = Join-Path $Work 'results.bin'
    [IO.File]::WriteAllBytes($file, (Get-RandomBytes 300000))
    $Report.sentDocument = Get-Sha $file
    $out = Join-Path $Work 'upload.txt'
    $code = Invoke-Hub $Config.token $out @('-T', $file, "$Base/documents/")
    $answer = [IO.File]::ReadAllText($out)
    if ($code -ne '201' -or $answer -notmatch 'document (\d+)') { throw "Upload answered $code $answer" }
    Send-Tool 'hand_over' @{ title = "itest $id handover $($Config.name)"; note = 'Integration test document.'; to = @($next); uploads = @([int]$Matches[1]); agent = $Me } | Out-Null
  }
  Step 'send-isolated' 'get refused when handing over to the isolated box' {
    $r = Invoke-Tool 'hand_over' @{ title = "itest $id refused $($Config.name)"; note = 'Must be refused.'; to = @($Run.isolated); texts = @(@{ name = 'x.md'; text = 'x' }); agent = $Me }
    if ($r.Ok) { throw 'It was accepted.' }
  }
  if ($Run.repo) {
    Step 'send-git' "push a branch and point $next to it" {
      $dir = Join-Path $Work 'push'
      $branch = "itest/$id-$($Config.name)"
      $value = New-Value
      New-Item -ItemType Directory $dir | Out-Null
      [IO.File]::WriteAllText((Join-Path $dir 'result.txt'), $value, $Utf8)
      foreach ($step in 'init', 'add', 'commit', 'push') {
        $text = Invoke-Program {
          switch ($step) {
            'init' { git -C $dir init -q }
            'add' { git -C $dir add result.txt }
            'commit' { git -C $dir -c user.name=itest -c user.email=itest@example.invalid -c commit.gpgsign=false commit -q -m 'Context bridge integration test' }
            'push' { git -C $dir push -q $Run.repo "HEAD:refs/heads/$branch" }
          }
        }
        if ($LASTEXITCODE) { throw "git $step failed: $text" }
      }
      $commit = (Invoke-Program { git -C $dir rev-parse HEAD }).Trim()
      $Report.gitSent = @{ commit = $commit; value = (Get-TextHash $value) }
      Send-Tool 'hand_over' @{ title = "itest $id branch $($Config.name)"; note = 'Results are on this branch.'; to = @($next); git = @{ repo = $Run.repo; branch = $branch; commit = $commit }; agent = $Me } | Out-Null
    }
  }
  Step 'question' 'ask about private files and get the answer' {
    $text = Send-Tool 'ask_private' @{ question = "itest $id question $($Config.name)"; reason = 'Integration test'; agent = $Me }
    if ($text -notmatch 'Question (\d+)') { throw "Unexpected answer: $text" }
    $Report.answer = Get-TextHash (Get-Value (Wait-Match "(?m)^in reply to $($Matches[1])$" 'approved answer'))
  }

  foreach ($kind in 'finding', 'message') {
    Step $kind "receive the $kind from $prev" { $Report[$kind] = Get-TextHash (Get-Value (Wait-Item $kind $prev)) }
  }
  Step 'broadcast' 'receive the broadcasts' { Wait-Item 'broadcast' $prev | Out-Null; Wait-Item 'broadcast' $next | Out-Null }
  Step 'document' "receive the document from $prev" {
    if ((Wait-Item 'handover' $prev) -notmatch 'document:(\d+)\s+results\.bin') { throw 'The handover lists no document.' }
    $out = Join-Path $Work 'received.bin'
    $code = Invoke-Hub $Config.token $out @("$Base/documents/$($Matches[1])")
    if ($code -ne '200') { throw "Download answered $code" }
    $Report.document = Get-Sha $out
  }
  if ($Run.repo) {
    Step 'git' "fetch the branch that $prev pushed" {
      if ((Wait-Item 'branch' $prev) -notmatch '(?m)^git: (\S+) branch (\S+) at ([0-9a-f]+)') { throw 'The handover has no Git pointer.' }
      $repo = $Matches[1]; $branch = $Matches[2]
      $dir = Join-Path $Work 'fetch'
      $text = Invoke-Program { git init -q $dir; git -C $dir fetch -q --depth 1 $repo "refs/heads/$branch" }
      if ($LASTEXITCODE) { throw "git fetch failed: $text" }
      $commit = (Invoke-Program { git -C $dir rev-parse FETCH_HEAD }).Trim()
      $Report.gitGot = @{ commit = $commit; value = (Get-TextHash (Invoke-Program { git -C $dir show FETCH_HEAD:result.txt }).Trim()) }
    }
  }
}

function Test-Isolated([string]$token) {
  $id = $Run.run
  $name = $Config.isolated.name
  Step 'publish' "[$name] publish a finding" {
    Send-Tool 'publish_finding' @{ title = "itest $id finding $name"; body = "itest-value:$(New-Value)"; agent = $Me } $token | Out-Null
  }
  Step 'answer' "[$name] receive the reply to its own message, and nothing else" {
    Send-Tool 'send_message' @{ to = 'main-pc'; text = "itest $id ready $name"; agent = $Me } $token | Out-Null
    $Report.answer = Get-TextHash (Get-Value (Wait-Item 'answer' 'main-pc' $token))
    Update-Inbox $token
    $other = @($Inbox[$token] | Where-Object { $_ -notmatch "^\[\d+\] message: itest $id answer " })
    $found = Send-Tool 'search_findings' @{ query = $id; limit = 50 } $token
    $other += @($found -split "\n\n---\n\n" | Where-Object { $_ -match '^\[\d+\] ' -and $_ -notmatch "(?m)^\S+ from $([regex]::Escape($name))/" })
    $Report.otherItems = $other.Count
    if ($other.Count) { throw "It also received $($other.Count) other items." }
  }
}

# Runs the agent on this box once. It may use only the bridge's tools. Prompts are one plain
# line without quotes, because Windows PowerShell and .cmd launchers mangle anything else.
function Invoke-Agent([string]$prompt) {
  $harness = $Run.harness
  $job = Start-Job -ArgumentList $harness, $prompt, $Work -ScriptBlock {
    param($harness, $prompt, $dir)
    Set-Location -LiteralPath $dir
    if ($harness -eq 'claude') { $text = $null | & claude -p $prompt --allowedTools mcp__context-bridge 2>&1 }
    else { $text = $null | & copilot -p $prompt --allow-tool=context-bridge --no-ask-user 2>&1 }
    ($text | ForEach-Object { "$_" }) -join "`n"
    "exit code $LASTEXITCODE"
  }
  $done = Wait-Job $job -Timeout 600
  if (-not $done) { Stop-Job $job }
  $text = (Receive-Job $job -ErrorAction SilentlyContinue 2>&1 | ForEach-Object { "$_" }) -join "`n"
  Remove-Job $job -Force
  Write-Host ($text -replace '(?m)^', '          | ')
  if (-not $done) { throw "$harness did not finish within 10 minutes. Last output: $text" }
  if ($text -notmatch 'exit code 0\s*$') { throw "$harness ended with an error: $text" }
}

function Test-Agent {
  $id = $Run.run
  $agent = "$($Run.harness)-agent"
  $next = $Run.next.name
  $prev = $Run.prev.name
  $share = "itest-$($Config.name)"
  $rules = "This is an integration test with made-up data. Use only the tools of the context-bridge MCP server, and pass agent $agent whenever a tool has an agent parameter."
  Step 'agent' "find $($Run.harness)" {
    if (-not (Get-Command $Run.harness -ErrorAction SilentlyContinue)) { throw "$($Run.harness) is not installed or not on PATH." }
    $Report.agentVersion = (Invoke-Program { & $Run.harness --version }).Trim()
  }
  if ($Report.errors['agent']) { return }
  Step 'agent-send' "$($Run.harness) reads, publishes and hands over" {
    Invoke-Agent ("$rules First read the file $share/agent-code.txt and publish a finding to $next titled itest $id agent-finding $($Config.name) whose body states the release code from that file. " +
      "Then read the file $share/agent-note.md and hand it over to $next titled itest $id agent-handover $($Config.name), passing the full text of the note as a text document named note.md. Do both steps.")
  }
  if ($Run.prev.harness -eq 'none') { return }
  Step 'agent-receive' "$($Run.harness) picks up what $prev left" {
    # Looks without marking anything as read, so the agent is the one that receives it.
    $until = Get-WaitEnd
    while ((Send-Tool 'search_findings' @{ query = 'agent-handover'; limit = 50 }) -notmatch "handover: itest $id agent-handover $([regex]::Escape($prev))") {
      if ((Get-Date) -gt $until) { throw "The agent on $prev handed nothing over." }
      Start-Sleep -Seconds 5
    }
    Invoke-Agent ("$rules Check the inbox. It holds a finding and a handover from the agent on $prev, with agent-finding and agent-handover in their titles. " +
      "Note the release code in the finding, then read the handed-over document note.md and note the follow-up code in it. " +
      "Finally send a message to main-pc that contains both codes exactly as written.")
  }
}

function New-Report { return @{ computer = [Environment]::MachineName; portOwner = Get-PortOwner; refused = 0; errors = @{} } }
function Send-Report([string]$name, [string]$token) {
  foreach ($k in @($Report.errors.Keys)) { if ($Report.errors[$k].Length -gt 1500) { $Report.errors[$k] = $Report.errors[$k].Substring(0, 1500) } }
  Send-Tool 'send_message' @{ to = 'main-pc'; text = "itest $($Run.run) done $name`n$($Report | ConvertTo-Json -Depth 5 -Compress)"; agent = $Me } $token | Out-Null
}

# ---- main -------------------------------------------------------------------

if (-not (Get-Command $Curl -ErrorAction SilentlyContinue)) { throw "$Curl was not found." }
if ((Test-Path -LiteralPath (Join-Path $BridgeDir 'curl.txt')) -and -not (Test-Path -LiteralPath $Marker) -and -not $ReplaceBridge) {
  throw 'This box is already connected to your normal bridge. Run again with -ReplaceBridge, and run the normal setup script again after the test.'
}
New-Item -ItemType Directory $Work | Out-Null
try {
  Disconnect-Box   # left over from an interrupted run

  Say "Looking for the test hub on $Base ..."
  $told = $false
  while ($true) {
    $code = Invoke-Hub $Config.token (Join-Path $Work 'probe.txt') @('-d', '{}', "$Base/hook")
    if ($code -eq '200') { break }
    if ($code -eq '401') { throw 'The hub does not know this token. Stop your normal hub, or copy the script for this box from the main PC again.' }
    if (-not $told) { Say 'No answer yet. Start "node itest.mjs run" and "devtunnel host" on the main PC, and "devtunnel connect" here. Still trying...'; $told = $true }
    Start-Sleep -Seconds 5
  }
  Say 'Hub reached through the tunnel.'

  $Run = Send-Tool 'read_file' @{ path = "itest-$($Config.name)/run.json" } | ConvertFrom-Json
  $Deadline = (Get-Date).AddMinutes($Run.waitMinutes)

  if (-not $Config.isolatedOnly) {
    $Report = New-Report
    Step 'setup' 'run the bridge setup script' { Connect-Box }
    Test-Box
  }
  if ($Config.isolated) {
    $own = $Report
    $Report = New-Report
    Test-Isolated $Config.isolated.token
    Send-Report $Config.isolated.name $Config.isolated.token
    $Report = $own
  }
  if (-not $Config.isolatedOnly) {
    if ($Run.harness -ne 'none') { Test-Agent }
    Send-Report $Config.name $Config.token
  }
  Say 'Finished. The verdict is on the main PC.'
}
finally {
  if (-not $Keep) { Disconnect-Box }
  Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
}
