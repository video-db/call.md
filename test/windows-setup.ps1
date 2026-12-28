# Run with Windows PowerShell 5.1. No app, network, or user data needed.
param([string]$Guard = (Join-Path $PSScriptRoot '..\build\windows\close.ps1'))
$ErrorActionPreference = 'Stop'
$original = $env:LOCALAPPDATA
$root = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$env:LOCALAPPDATA = Join-Path $root ("Profile-" + [char]0x6771 + [char]0x4eac)
$path = Join-Path $env:LOCALAPPDATA 'Programs\call-md\Call.md.exe'
$session = @{ pid = 100; exe = $path; port = 1234; token = 'fixture' }
$recorder = Join-Path $env:LOCALAPPDATA 'Programs\call-md\resources\app\runtime\node_modules\videodb\bin\capture.exe'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$fixture = @{ requests = @(); open = $true; capture = $null; owner = $me }
function Get-Process($Name) {
    if ($Name -eq 'capture') {
        if ($fixture.capture) { [pscustomobject]@{ Id = 200; Path = $fixture.capture } }
    } elseif ($fixture.open) { [pscustomobject]@{ Id = 100; Path = $path } }
}
# Windows can take long to say who runs a program: both questions are given a limit, and no answer counts as this person's.
function Get-CimInstance($Class, $Filter, $OperationTimeoutSec) {
    if (!$OperationTimeoutSec) { throw 'No limit' }
    [pscustomobject]@{ ProcessId = 200 }
}
function Invoke-CimMethod($MethodName, $OperationTimeoutSec) {
    if (!$OperationTimeoutSec) { $fixture.unlimited = $true }
    if ($fixture.owner -eq 'timeout') { throw 'Timed out' }
    [pscustomobject]@{ Sid = $fixture.owner }
}
function Start-Sleep($Milliseconds) {
    $fixture.elapsed += $Milliseconds
    if ($fixture.elapsed -ge $fixture.exitAt) { $fixture.open = $false }
    if ($fixture.captureEndsAt -and $fixture.elapsed -ge $fixture.captureEndsAt) { $fixture.capture = $null }
}
function Invoke-RestMethod {
    param($Uri, $Method, $Body)
    $fixture.requests += ([uri]$Uri).AbsolutePath
    if ($Method -eq 'Post') {
        if (!(ConvertFrom-Json $Body).when_idle) { throw 'missing idle guard' }
        $fixture.open = $false
        return @{ok = $true}
    }
    return $fixture.status
}
function Check($expected, $requests) {
    if ($LASTEXITCODE -ne $expected -or ($fixture.requests -join ',') -ne $requests) {
        throw "Expected $expected ($requests), got $LASTEXITCODE ($fixture.requests)"
    }
    $fixture.requests = @()
}
try {
    $dir = New-Item -ItemType Directory -Force (Join-Path $env:LOCALAPPDATA 'Call.md')
    [IO.File]::WriteAllText((Join-Path $dir.FullName 'recorder.json'), ($session | ConvertTo-Json))
    $fixture.status = @{busy = $false}
    & $Guard
    Check 13 '/status'
    & $Guard -Quit
    Check 13 '/status'
    # Simulate a slow Windows shutdown without waiting on the wall clock.
    $fixture.elapsed = 0
    $fixture.exitAt = 15000
    & $Guard -WaitOnly -Updated
    Check 0 ''
    if ($fixture.elapsed -ne 15000) { throw 'Did not wait for process exit' }
    $diagnostic = Join-Path $dir.FullName 'setup-wait.log'
    if ((Get-Content $diagnostic) -notmatch '^wait_ms=[0-9]+ outcome=closed$') { throw 'Unexpected wait diagnostic' }
    $fixture.open = $true
    $fixture.elapsed = 0
    $fixture.exitAt = 90000
    & $Guard -WaitOnly -Updated
    Check 12 ''
    if ($fixture.elapsed -ne 60000) { throw 'Incorrect update timeout' }
    if ((Get-Content $diagnostic) -notmatch '^wait_ms=[0-9]+ outcome=timeout$') { throw 'Unexpected timeout diagnostic' }
    $fixture.elapsed = 0
    & $Guard -WaitOnly
    Check 12 ''
    if ($fixture.elapsed -ne 12000) { throw 'Ordinary wait changed' }
    $fixture.status.atomic_idle_quit = $true
    & $Guard
    Check 10 '/status'
    $fixture.status.busy_with = @('recording')
    & $Guard -Quit
    Check 11 '/status'
    $fixture.status.busy_with = @()
    & $Guard -Quit
    Check 0 '/status,/quit'
    & $Guard -WaitOnly
    Check 0 ''
    # From 2.2.1 Call.md says itself whether an update has to wait.
    $fixture.open = $true
    $fixture.status = @{ busy = $true; busy_with = @('delivery'); update_held = $false; atomic_idle_quit = $true }
    & $Guard
    Check 10 '/status'
    $fixture.status.update_held = $true
    & $Guard
    Check 12 '/status'
    # 2.2.0 does not: busy decides.
    $fixture.status = @{ busy = $true; busy_with = @('delivery'); atomic_idle_quit = $true }
    & $Guard
    Check 12 '/status'
    # Call.md has closed, its recorder has not: waited for, then said, never ended.
    $fixture.open = $false
    $fixture.capture = $recorder
    $fixture.elapsed = 0
    $fixture.captureEndsAt = 3000
    & $Guard
    Check 0 ''
    if ($fixture.elapsed -ne 3000) { throw 'Did not wait for the recorder' }
    $fixture.captureEndsAt = $null
    foreach ($case in @(@{ args = @{}; limit = 12000 }, @{ args = @{ Quit = $true }; limit = 40050 }, @{ args = @{ WaitOnly = $true }; limit = 12000 }, @{ args = @{ WaitOnly = $true; Updated = $true }; limit = 60000 })) {
        $fixture.capture = $recorder
        $fixture.elapsed = 0
        $with = $case.args
        & $Guard @with
        Check 14 ''
        if ($fixture.elapsed -ne $case.limit) { throw "Waited $($fixture.elapsed), not $($case.limit)" }
    }
    # Another app's recorder at another path, or another person's, never counts.
    $fixture.capture = 'C:\Program Files\Other\capture.exe'
    & $Guard
    Check 0 ''
    $fixture.capture = $recorder
    $fixture.owner = 'S-1-5-21-0-0-0-1001'
    & $Guard
    Check 0 ''
    # Whose it is cannot be told in time: it counts as still running.
    $fixture.owner = 'timeout'
    $fixture.elapsed = 0
    & $Guard
    Check 14 ''
    if ($fixture.unlimited) { throw 'The owner was asked for without a limit' }
    'Windows setup guard passed'
} finally {
    $env:LOCALAPPDATA = $original
    Remove-Item -LiteralPath $root -Force -Recurse
}
