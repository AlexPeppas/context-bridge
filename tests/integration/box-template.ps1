# Context bridge integration test, one machine's side. Made by "itest.mjs setup" on the main PC,
# where "itest.mjs run" starts the main PC's own copy. On a devbox:
#
#   powershell -ExecutionPolicy Bypass -File .\itest-<box>.ps1
#
# It connects this box to the test hub, exchanges made-up data with the other boxes, and has
# the agent on this box use the bridge. Afterwards it puts this box back as it was, including a
# normal bridge that was already installed (-Keep skips that).
# The verdict appears on the main PC. The tokens below work only on the test hub.
param([switch]$Keep)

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

# Files the bridge setup changes. Each is saved before the test and put back afterwards.
function Get-TouchedFiles {
  $claude = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
  $codex = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
  $copilot = if ($env:COPILOT_HOME) { $env:COPILOT_HOME } else { Join-Path $HOME '.copilot' }
  return @((Join-Path $claude 'settings.json'), (Join-Path $claude 'settings.json.before-context-bridge'), (Join-Path $codex 'config.toml'),
    (Join-Path (Join-Path $copilot 'hooks') 'context-bridge.json'), (Join-Path $copilot 'mcp-config.json'), (Join-Path $copilot 'mcp-config.json.before-context-bridge'))
}
function Get-ShaOrNone([string]$file) { if (Test-Path -LiteralPath $file) { return Get-Sha $file } else { return '' } }

# Runs the bridge's own setup script in a separate PowerShell. Returns its output.
function Invoke-BridgeSetup([string]$text) {
  $file = Join-Path $Work 'bridge-setup.ps1'
  [IO.File]::WriteAllText($file, $text, $Utf8)
  $shell = (Get-Process -Id $PID).Path
  $out = Invoke-Program { & $shell -NoProfile -ExecutionPolicy Bypass -File $file }
  $exit = $LASTEXITCODE
  Remove-Item -LiteralPath $file
  if ($exit) { throw "The bridge setup script failed: $out" }
  return $out
}

function Connect-Box {
  New-Item -ItemType Directory -Force $BridgeDir | Out-Null
  $curlFile = Join-Path $BridgeDir 'curl.txt'
  $state = @{ installed = (Test-Path -LiteralPath $curlFile); before = @(); after = @() }
  if ($state.installed) { Copy-Item -LiteralPath $curlFile (Join-Path $BridgeDir 'itest-saved-curl.txt') -Force }
  $files = @(Get-TouchedFiles)
  for ($i = 0; $i -lt $files.Count; $i++) {
    $state.before += Get-ShaOrNone $files[$i]
    if ($state.before[$i]) { Copy-Item -LiteralPath $files[$i] (Join-Path $BridgeDir "itest-saved-$i") -Force }
  }
  [IO.File]::WriteAllText($Marker, ($state | ConvertTo-Json), $Utf8)
  try { $text = Invoke-BridgeSetup $BridgeSetup }
  finally {
    foreach ($f in $files) { $state.after += Get-ShaOrNone $f }
    [IO.File]::WriteAllText($Marker, ($state | ConvertTo-Json), $Utf8)
  }
  if ($text -notmatch 'Hub reached') { throw "The bridge setup script did not reach the hub: $text" }
  # One agent that fails is only a warning there. It matters here if it is the agent under test.
  $label = switch ($Run.harness) { 'claude' { 'Claude Code' } 'copilot' { 'Copilot' } 'copilot-app' { 'Copilot' } }
  if ($label -and $text -match "$label was not connected") { throw "The bridge setup script did not connect ${label}: $text" }
}

# Takes the bridge out of Copilot's server list. Not with "copilot mcp remove": next to the Copilot app,
# "copilot" can be a launcher with no CLI behind it.
function Remove-CopilotServer([string]$file) {
  if (-not (Test-Path -LiteralPath $file)) { return }
  $config = [IO.File]::ReadAllText($file) | ConvertFrom-Json
  if (-not $config.mcpServers -or -not $config.mcpServers.'context-bridge') { return }
  $config.mcpServers.PSObject.Properties.Remove('context-bridge')
  [IO.File]::WriteAllText($file, ($config | ConvertTo-Json -Depth 50), $Utf8)
}

function Disconnect-Box {
  if (-not (Test-Path -LiteralPath $Marker)) { return }
  $state = [IO.File]::ReadAllText($Marker) | ConvertFrom-Json
  $files = @(Get-TouchedFiles)
  # A file that something else changed during the test is not overwritten.
  $changed = @(for ($i = 0; $i -lt $files.Count; $i++) { @($state.after).Count -and (Get-ShaOrNone $files[$i]) -ne @($state.after)[$i] })
  if (Get-Command claude -ErrorAction SilentlyContinue) { Invoke-Program { claude mcp remove --scope user context-bridge } | Out-Null }
  if (Get-Command codex -ErrorAction SilentlyContinue) { Invoke-Program { codex mcp remove context-bridge } | Out-Null }
  $copilotFile = $files | Where-Object { $_ -like '*mcp-config.json' }
  try { Remove-CopilotServer $copilotFile }
  catch { Write-Warning "Could not take the test hub out of ${copilotFile}: $($_.Exception.Message)" }
  $curlFile = Join-Path $BridgeDir 'curl.txt'
  $savedCurl = Join-Path $BridgeDir 'itest-saved-curl.txt'
  if ($state.installed) {
    # Register the normal bridge again, with this box's own token.
    try {
      $token = [regex]::Match([IO.File]::ReadAllText($savedCurl), 'Bearer ([^"\s]+)').Groups[1].Value
      $port = $Config.port
      # The port is in config.json on the main PC and in devbox.json on a devbox.
      foreach ($f in 'config.json', 'devbox.json') {
        $f = Join-Path $BridgeDir $f
        if (Test-Path -LiteralPath $f) { $port = ([IO.File]::ReadAllText($f) | ConvertFrom-Json).port }
      }
      $text = $BridgeSetup -replace "(?m)^\`$token = '.*'", "`$token = '$token'" -replace '(?m)^\$port = \d+', "`$port = $port"
      $out = Invoke-BridgeSetup $text
      if ($out -match 'was not connected') { throw $out.Replace($token, '<token>') }
      Say 'Connected this box to your normal bridge again.'
    }
    catch { Write-Warning "Your normal bridge was not fully reconnected: $($_.Exception.Message) $(if ($Config.isMain) { 'Run install.ps1 main again.' } else { 'Run install.ps1 devbox again. It needs no invite.' })" }
    Copy-Item -LiteralPath $savedCurl $curlFile -Force
  }
  else { Remove-Item -LiteralPath $curlFile -Force -ErrorAction SilentlyContinue }
  # A run that was interrupted may come from an older script that saved fewer files.
  for ($i = 0; $i -lt [Math]::Min($files.Count, @($state.before).Count); $i++) {
    $saved = Join-Path $BridgeDir "itest-saved-$i"
    if ($changed[$i]) {
      if (-not $state.installed) { Write-Warning "$($files[$i]) changed during the test, so it was not restored. Remove any hooks there that mention .context-bridge/curl.txt." }
    }
    elseif (@($state.before)[$i]) { Copy-Item -LiteralPath $saved $files[$i] -Force }
    else { Remove-Item -LiteralPath $files[$i] -Force -ErrorAction SilentlyContinue }
  }
  Remove-Item -Path (Join-Path $BridgeDir 'itest-saved-*'), $Marker -Force -ErrorAction SilentlyContinue
}

# ---- the test ---------------------------------------------------------------

# Titles say who sent an item, and each target gets its own entry in the report.
function Test-Machine {
  $id = $Run.run
  $own = $Config.name
  $share = "itest-$own"
  $others = @($Run.others | ForEach-Object { $_.name })
  foreach ($o in $others) { $Report.got[$o] = @{} }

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
    $tries = @("$share/../$($others[0])/permitted.txt", "$share/.env")
    # The main PC may read every share, so only a devbox can be refused another machine's.
    if (-not $Config.isMain) { $tries += "itest-$($others[0])/permitted.txt" }
    foreach ($p in $tries) { if (-not (Invoke-Tool 'read_file' @{ path = $p }).Ok) { $Report.refused++ } }
    if (-not $Config.isMain) {
      if ((Invoke-Hub $Config.token (Join-Path $Work 'refused.bin') @("$Base/files?path=itest-$($others[0])/data.bin")) -eq '404') { $Report.refused++ }
      $tries += 'download'
    }
    if ($Report.refused -ne $tries.Count) { throw "Only $($Report.refused) of $($tries.Count) were refused." }
  }

  Step 'send-finding' "publish a finding to $($others -join ', ') and a broadcast" {
    Send-Tool 'publish_finding' @{ title = "itest $id finding $own"; body = "itest-value:$(New-Value)"; to = $others; agent = $Me } | Out-Null
    Send-Tool 'publish_finding' @{ title = "itest $id broadcast $own"; body = "itest-value:$(New-Value)"; agent = $Me } | Out-Null
  }
  Step 'send-message' "send a message to $($others -join ', ')" {
    foreach ($o in $others) { Send-Tool 'send_message' @{ to = $o; text = "itest $id message $own`nitest-value:$(New-Value)"; agent = $Me } | Out-Null }
  }
  Step 'send-document' "hand a document to $($others -join ', ')" {
    $file = Join-Path $Work 'results.bin'
    [IO.File]::WriteAllBytes($file, (Get-RandomBytes 300000))
    $Report.sentDocument = Get-Sha $file
    $out = Join-Path $Work 'upload.txt'
    $code = Invoke-Hub $Config.token $out @('-T', $file, "$Base/documents/")
    $answer = [IO.File]::ReadAllText($out)
    if ($code -ne '201' -or $answer -notmatch 'document (\d+)') { throw "Upload answered $code $answer" }
    Send-Tool 'hand_over' @{ title = "itest $id handover $own"; note = 'Integration test document.'; to = $others; uploads = @([int]$Matches[1]); agent = $Me } | Out-Null
  }
  Step 'send-isolated' 'get refused when handing over to the isolated box' {
    $r = Invoke-Tool 'hand_over' @{ title = "itest $id refused $own"; note = 'Must be refused.'; to = @($Run.isolated); texts = @(@{ name = 'x.md'; text = 'x' }); agent = $Me }
    if ($r.Ok) { throw 'It was accepted.' }
  }
  if ($Run.repo) {
    Step 'send-git' "push a branch and point $($others -join ', ') to it" {
      $dir = Join-Path $Work 'push'
      $branch = "itest/$id-$own"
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
      Send-Tool 'hand_over' @{ title = "itest $id branch $own"; note = 'Results are on this branch.'; to = $others; git = @{ repo = $Run.repo; branch = $branch; commit = $commit }; agent = $Me } | Out-Null
    }
  }
  if (-not $Config.isMain) {
    Step 'question' 'ask about private files and get the answer' {
      $text = Send-Tool 'ask_private' @{ question = "itest $id question $own"; reason = 'Integration test'; agent = $Me }
      if ($text -notmatch 'Question (\d+)') { throw "Unexpected answer: $text" }
      $Report.answer = Get-TextHash (Get-Value (Wait-Match "(?m)^in reply to $($Matches[1])$" 'approved answer'))
    }
  }

  foreach ($from in $others) {
    $got = $Report.got[$from]
    foreach ($kind in 'finding', 'message', 'broadcast') {
      Step "$kind-$from" "receive the $kind from $from" { $got[$kind] = Get-TextHash (Get-Value (Wait-Item $kind $from)) }
    }
    Step "document-$from" "receive the document from $from" {
      if ((Wait-Item 'handover' $from) -notmatch 'document:(\d+)\s+results\.bin') { throw 'The handover lists no document.' }
      $out = Join-Path $Work 'received.bin'
      $code = Invoke-Hub $Config.token $out @("$Base/documents/$($Matches[1])")
      if ($code -ne '200') { throw "Download answered $code" }
      $got.document = Get-Sha $out
    }
    if ($Run.repo) {
      Step "git-$from" "fetch the branch that $from pushed" {
        if ((Wait-Item 'branch' $from) -notmatch '(?m)^git: (\S+) branch (\S+) at ([0-9a-f]+)') { throw 'The handover has no Git pointer.' }
        $repo = $Matches[1]; $branch = $Matches[2]
        $dir = Join-Path $Work "fetch-$from"
        $text = Invoke-Program { git init -q $dir; git -C $dir fetch -q --depth 1 $repo "refs/heads/$branch" }
        if ($LASTEXITCODE) { throw "git fetch failed: $text" }
        $commit = (Invoke-Program { git -C $dir rev-parse FETCH_HEAD }).Trim()
        $got.git = @{ commit = $commit; value = (Get-TextHash (Invoke-Program { git -C $dir show FETCH_HEAD:result.txt }).Trim()) }
      }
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
    # What an agent's hooks would be told, when a session starts and when the person asks about the others' work.
    foreach ($hook in @{ hook_event_name = 'SessionStart'; source = 'startup' }, @{ hook_event_name = 'UserPromptSubmit'; prompt = "What is in itest $id broadcast from main-pc?" }) {
      $hook.session_id = 'itest-isolated'
      $body = Join-Path $Work 'hook.json'
      $out = Join-Path $Work 'hook-answer.json'
      [IO.File]::WriteAllText($body, ($hook | ConvertTo-Json -Compress), $Utf8)
      $code = Invoke-Hub $token $out @('--data-binary', "@$body", "$Base/hook")
      if ($code -ne '200') { throw "The hook address answered $code" }
      $other += @([regex]::Matches([IO.File]::ReadAllText($out), "itest $id "))
    }
    $Report.otherItems = $other.Count
    if ($other.Count) { throw "It also received $($other.Count) other items." }
  }
}

# Runs the agent on this box once. It may use only the bridge's tools. Prompts are one plain
# line without quotes, because Windows PowerShell and .cmd launchers mangle anything else.
function Invoke-Agent([string]$prompt) {
  $harness = $Run.harness
  if ($harness -eq 'copilot-app') { Invoke-App $prompt; return }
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

# The Copilot app cannot be started with a prompt from here, so a person pastes it.
function Invoke-App([string]$prompt) {
  $copied = $true
  try { Set-Clipboard -Value $prompt } catch { $copied = $false }
  Write-Host ''
  Say "YOUR TURN: open a NEW session in the Copilot app and $(if ($copied) { 'paste (the text below is on your clipboard)' } else { 'copy the text below into it' })."
  Write-Host "Allow the context-bridge tools if the app asks.`n`n$prompt`n"
  Read-Host 'When the app has finished, press Enter here' | Out-Null
}

# Waits for a finding or handover without marking it as read, so the agent is the one that receives it.
function Wait-Search([string]$kind, [string]$from) {
  $until = Get-WaitEnd
  while ((Send-Tool 'search_findings' @{ query = $kind; limit = 50 }) -notmatch "(?m)^\[\d+\] \w+: itest $($Run.run) $kind $([regex]::Escape($from))$") {
    if ((Get-Date) -gt $until) { throw "No $kind arrived from $from in time." }
    Start-Sleep -Seconds 3
  }
}
function New-Code { return (@(1..3 | ForEach-Object { 1000 + [BitConverter]::ToUInt16((Get-RandomBytes 2), 0) % 9000 }) -join '-') }

function Test-Agent {
  $id = $Run.run
  $own = $Config.name
  $agent = "$($Run.harness)-agent"
  $share = "itest-$own"
  $others = @($Run.others | ForEach-Object { $_.name })
  $senders = @($Run.others | Where-Object { $_.harness -ne 'none' } | ForEach-Object { $_.name })
  $rules = "This is an integration test with made-up data. Use only the tools of the context-bridge MCP server, and pass agent $agent whenever a tool has an agent parameter."
  Step 'agent' "find $($Run.harness)" {
    if ($Run.harness -eq 'copilot-app') {
      $Report.agentVersion = 'Copilot app, prompts pasted by a person'
      Say 'YOUR TURN: quit the Copilot app completely and open it again, so that it connects to the test hub.'
      Read-Host 'Press Enter when it is open' | Out-Null
      return
    }
    if (-not (Get-Command $Run.harness -ErrorAction SilentlyContinue)) { throw "$($Run.harness) is not installed or not on PATH." }
    $Report.agentVersion = (Invoke-Program { & $Run.harness --version }).Trim()
  }
  if ($Report.errors['agent']) { return }

  # The scripts stop reading the inbox before any agent starts, so new items are left for the agents.
  Step 'agents-start' 'wait until every machine is ready for the agents' {
    Send-Tool 'publish_finding' @{ title = "itest $id scripts-done $own"; body = 'The agents can start.'; to = $others; agent = $Me } | Out-Null
    foreach ($o in $others) { Wait-Search 'scripts-done' $o }
  }
  Step 'agent-send' "$($Run.harness) reads, publishes and hands over" {
    # One code is in a file on the main PC. The other exists only on this machine until the agent hands it over.
    $local = New-Code
    $Report.localCode = Get-TextHash $local
    $to = $others -join ' and '
    Invoke-Agent ("$rules First read the file $share/agent-code.txt and publish one finding to $to titled itest $id agent-finding $own whose body states the release code from that file. " +
      "Then hand over one text document named note.md to $to titled itest $id agent-handover $own, with the text: The follow-up code for $own is $local. Do both steps.")
  }
  if (-not $senders.Count) { return }
  Step 'agent-receive' "$($Run.harness) picks up what $($senders -join ' and ') left, and replies" {
    foreach ($o in $senders) { Wait-Search 'agent-handover' $o }
    Invoke-Agent ("$rules Check the inbox. It holds a finding and a handover from the agent on each of these machines: $($senders -join ', '). Their titles contain agent-finding and agent-handover. " +
      "For each of these machines, note the release code in its finding, then read its handed-over document note.md and note the follow-up code in it. " +
      "Then send that machine a message that contains both of its codes exactly as written. Send one message per machine.")
  }
}

function New-Report { return @{ computer = [Environment]::MachineName; portOwner = Get-PortOwner; refused = 0; got = @{}; errors = @{} } }
function Send-Report([string]$name, [string]$token) {
  foreach ($k in @($Report.errors.Keys)) { if ($Report.errors[$k].Length -gt 1500) { $Report.errors[$k] = $Report.errors[$k].Substring(0, 1500) } }
  Send-Tool 'send_message' @{ to = 'main-pc'; text = "itest $($Run.run) done $name`n$($Report | ConvertTo-Json -Depth 6 -Compress)"; agent = $Me } $token | Out-Null
}

# ---- main -------------------------------------------------------------------

if (-not (Get-Command $Curl -ErrorAction SilentlyContinue)) { throw "$Curl was not found." }
New-Item -ItemType Directory $Work | Out-Null
try {
  Disconnect-Box   # left over from an interrupted run

  Say "Looking for the test hub on $Base ..."
  $told = $false
  while ($true) {
    $code = Invoke-Hub $Config.token (Join-Path $Work 'probe.txt') @('-d', '{}', "$Base/hook")
    if ($code -eq '200') { break }
    if ($code -eq '401') { throw 'The hub does not know this token. Close your normal hub window on the main PC, or copy the script for this box from the main PC again.' }
    if (-not $told) { Say 'No answer yet. Start "node itest.mjs run" on the main PC, and check that the tunnel runs on both machines. Still trying...'; $told = $true }
    Start-Sleep -Seconds 5
  }
  Say 'Hub reached.'

  $Run = Send-Tool 'read_file' @{ path = "itest-$($Config.name)/run.json" } | ConvertFrom-Json
  $Deadline = (Get-Date).AddMinutes($Run.waitMinutes)

  if (-not $Config.isolatedOnly) {
    $Report = New-Report
    Step 'setup' 'run the bridge setup script' { Connect-Box }
    Test-Machine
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
}
finally {
  if (-not $Keep) { Say 'Putting this box back as it was. Keep this window open...'; Disconnect-Box }
  Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
}
if ($Run.harness -eq 'copilot-app' -and -not $Keep) { Say 'Quit the Copilot app and open it again, so that it goes back to your normal bridge.' }
Say 'Finished. The verdict is on the main PC.'
