# Ask only the installed recorder to quit, and only when idle. Never terminate a process.
# Exit 0: closed, 10: open, 11: recording, 12: busy or unavailable.
param([switch]$Quit)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $env:LOCALAPPDATA 'Programs\call-md\Call.md.exe'
function Running {
    Get-Process -Name Call.md -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
}
try {
    if (!(Running)) { exit 0 }
    $app = Get-Content -Raw -LiteralPath "$env:LOCALAPPDATA\Call.md\recorder.json" | ConvertFrom-Json
    if ($app.exe -ne $exe -or (Running).Id -notcontains $app.pid) { exit 12 }
    $uri = "http://127.0.0.1:$([int]$app.port)"
    $request = @{
        Headers = @{ Authorization = "Bearer $($app.token)" }
        TimeoutSec = 4
        MaximumRedirection = 0
    }
    if (!$Quit) {
        $state = Invoke-RestMethod @request -Uri "$uri/status"
        if ($state.busy_with -contains 'recording') { exit 11 }
        if ($state.busy) { exit 12 }
        exit 10
    }
    # The recorder checks again in case a call started while the dialog was open.
    $reply = Invoke-RestMethod @request -Uri "$uri/quit" -Method Post -ContentType 'application/json' -Body '{"when_idle":true}'
    if ($reply.busy_with -contains 'recording') { exit 11 }
    if ($reply.ok) {
        for ($i = 0; $i -lt 80; $i++) {
            if (!(Running)) { exit 0 }
            Start-Sleep -Milliseconds 150
        }
    }
} catch {
    # During a silent update the recorder may already be exiting.
    Start-Sleep -Milliseconds 800
    if (!(Running)) { exit 0 }
}
exit 12
