# Exit 0: closed, 10: open, 11: recording, 12: busy or unavailable, 13: quit manually.
param([switch]$Quit, [switch]$WaitOnly, [switch]$Updated)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $env:LOCALAPPDATA 'Programs\call-md\Call.md.exe'
function Running {
    Get-Process -Name Call.md -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
}
function WaitForExit {
    # Setup can start several seconds before Windows finishes closing the old app.
    $limit = if ($Updated) { 60000 } else { 12000 }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $waited = 0
    while (Running) {
        if ($waited -ge $limit -or $watch.ElapsedMilliseconds -ge $limit) { break }
        Start-Sleep -Milliseconds 150
        $waited += 150
    }
    $open = [bool](Running)
    if ($Updated) {
        # Only the most recent update wait, without process details or user paths.
        $outcome = if ($open) { 'timeout' } else { 'closed' }
        try {
            $file = Join-Path $env:LOCALAPPDATA 'Call.md\setup-wait.log'
            Set-Content -LiteralPath $file -Encoding ASCII -Value "wait_ms=$($watch.ElapsedMilliseconds) outcome=$outcome"
        } catch {
            # A diagnostic failure must not prevent the update.
        }
    }
    if ($open) { exit 12 }
    exit 0
}
try {
    # The updater starts setup as it exits. Never send a quit request in silent mode.
    if ($WaitOnly) { WaitForExit }
    if (!(Running)) { exit 0 }
    $app = Get-Content -Raw -Encoding UTF8 -LiteralPath "$env:LOCALAPPDATA\Call.md\recorder.json" | ConvertFrom-Json
    if ($app.exe -ne $exe -or (Running).Id -notcontains $app.pid) { exit 12 }
    $uri = "http://127.0.0.1:$([int]$app.port)"
    $request = @{
        Headers = @{ Authorization = "Bearer $($app.token)" }
        TimeoutSec = 4
        MaximumRedirection = 0
    }
    $state = Invoke-RestMethod @request -Uri "$uri/status"
    if ($state.busy_with -contains 'recording') { exit 11 }
    if ($state.busy) { exit 12 }
    # Check the running app's capability on every invocation, including after the prompt.
    if ($state.atomic_idle_quit -ne $true) { exit 13 }
    if (!$Quit) { exit 10 }
    $reply = Invoke-RestMethod @request -Uri "$uri/quit" -Method Post -ContentType 'application/json' -Body '{"when_idle":true,"installer":true}'
    if ($reply.busy_with -contains 'recording') { exit 11 }
    # A call may still start after the reply. Only actual process exit allows setup to proceed.
    if ($reply.ok) { WaitForExit }
} catch {
    if (!(Running)) { exit 0 }
}
exit 12
