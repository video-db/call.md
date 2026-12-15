# Run with Windows PowerShell 5.1. No app, network, or user data needed.
param([string]$Guard = (Join-Path $PSScriptRoot '..\build\windows\close.ps1'))
$ErrorActionPreference = 'Stop'
$original = $env:LOCALAPPDATA
$root = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$env:LOCALAPPDATA = Join-Path $root ("Profile-" + [char]0x6771 + [char]0x4eac)
$path = Join-Path $env:LOCALAPPDATA 'Programs\call-md\Call.md.exe'
$session = @{ pid = 100; exe = $path; port = 1234; token = 'fixture' }
$fixture = @{ requests = @(); open = $true }
function Get-Process {
    if ($fixture.open) { [pscustomobject]@{ Id = 100; Path = $path } }
}
function Start-Sleep($Milliseconds) {
    $fixture.elapsed += $Milliseconds
    if ($fixture.elapsed -ge $fixture.exitAt) { $fixture.open = $false }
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
    'Windows setup guard passed'
} finally {
    $env:LOCALAPPDATA = $original
    Remove-Item -LiteralPath $root -Force -Recurse
}
