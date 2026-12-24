# Exit 0: closed, 10: open, 11: recording, 12: busy or unavailable, 13: quit manually, 14: closed, but its recorder still runs.
param([switch]$Quit, [switch]$WaitOnly, [switch]$Updated)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $env:LOCALAPPDATA 'Programs\call-md\Call.md.exe'
$capture = Join-Path $env:LOCALAPPDATA 'Programs\call-md\resources\app\runtime\node_modules\videodb\bin\capture.exe'
function Running {
    Get-Process -Name Call.md -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
}
# This install's recorder, run by this person: its file cannot be replaced while it runs. It may still be saving, so it is never ended here.
function Recorder {
    foreach ($process in @(Get-Process -Name capture -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $capture })) {
        try {
            $owner = (Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)" -OperationTimeoutSec 4 | Invoke-CimMethod -MethodName GetOwnerSid -OperationTimeoutSec 4).Sid
        } catch {
            $owner = $null
        }
        if (!$owner -or $owner -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { return $true }
    }
    return $false
}
function WaitForExit {
    # Setup can start several seconds before Windows finishes closing the old app.
    # After "Quit and install", Call.md may take 20 seconds to close, and its recorder a few more.
    $limit = if ($Updated) { 60000 } elseif ($Quit) { 40000 } else { 12000 }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $waited = 0
    while ((Running) -or (Recorder)) {
        if ($waited -ge $limit -or $watch.ElapsedMilliseconds -ge $limit) { break }
        Start-Sleep -Milliseconds 150
        $waited += 150
    }
    $open = [bool](Running)
    $left = !$open -and (Recorder)
    if ($Updated) {
        # Only the most recent update wait, without process details or user paths.
        $outcome = if ($open) { 'timeout' } elseif ($left) { 'recorder' } else { 'closed' }
        try {
            $file = Join-Path $env:LOCALAPPDATA 'Call.md\setup-wait.log'
            Set-Content -LiteralPath $file -Encoding ASCII -Value "wait_ms=$($watch.ElapsedMilliseconds) outcome=$outcome"
        } catch {
            # A diagnostic failure must not prevent the update.
        }
    }
    if ($open) { exit 12 }
    if ($left) { exit 14 }
    exit 0
}
try {
    # The updater starts setup as it exits. Never send a quit request in silent mode.
    if ($WaitOnly) { WaitForExit }
    if (!(Running)) { WaitForExit }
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
    # From 2.2.1 Call.md says whether an update has to wait. A call that only processes does not hold it.
    $held = if ($null -ne $state.update_held) { $state.update_held } else { $state.busy }
    if ($held) { exit 12 }
    # Check the running app's capability on every invocation, including after the prompt.
    if ($state.atomic_idle_quit -ne $true) { exit 13 }
    if (!$Quit) { exit 10 }
    $reply = Invoke-RestMethod @request -Uri "$uri/quit" -Method Post -ContentType 'application/json' -Body '{"when_idle":true,"installer":true}'
    if ($reply.busy_with -contains 'recording') { exit 11 }
    # A call may still start after the reply. Only actual process exit allows setup to proceed.
    if ($reply.ok) { WaitForExit }
} catch {
    if (!(Running)) { WaitForExit }
}
exit 12
