$ErrorActionPreference = 'Stop'
try {
    $discovery = Join-Path $env:BDDEVCREW_HOME 'local-serv.json'
    if (-not (Test-Path -LiteralPath $discovery)) { exit 0 }

    $entry = Get-Content -Raw -LiteralPath $discovery | ConvertFrom-Json
    $daemonId = [int]$entry.pid
    if ($daemonId -le 0) { throw 'Invalid Crew daemon registration.' }
    $daemon = Get-Process -Id $daemonId -ErrorAction SilentlyContinue
    if (-not $daemon) { exit 0 }
    $null = $daemon.Handle
    if ($daemon.HasExited) { exit 0 }

    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$daemonId"
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if (-not $info -or ((Invoke-CimMethod -InputObject $info -MethodName GetOwnerSid).Sid -ne $me) -or
        $info.Name -notmatch '^(electron|BDDevCrew|node)\.exe$' -or
        $info.CommandLine -notmatch '(?i)[\\/]dist-electron[\\/]daemon\.cjs"?\s*$') {
        throw 'Registered process is not a verified BDDevCrew daemon. Nothing was stopped.'
    }
    if ($null -eq $entry.port) { throw 'Crew UI owns the local daemon. Close that UI before starting the standalone daemon.' }

    $parentId = [int]$info.ParentProcessId
    $parent = Get-Process -Id $parentId -ErrorAction SilentlyContinue
    if (-not $parent) { throw 'Could not verify the existing Crew server launcher.' }
    $null = $parent.Handle
    $hostInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$parentId"
    if ($parent.HasExited -or -not $hostInfo -or $hostInfo.CreationDate -gt $info.CreationDate -or
        ((Invoke-CimMethod -InputObject $hostInfo -MethodName GetOwnerSid).Sid -ne $me) -or
        $hostInfo.Name -notmatch '^(electron|BDDevCrew|node)\.exe$' -or $hostInfo.CommandLine -notmatch '(?:^|\s)--serv(?:\s|$)') {
        throw 'Could not verify the existing Crew server launcher. Nothing was stopped.'
    }

    Write-Host "Stopping BDDevCrew server (PID $daemonId)..."
    if ($info.CommandLine -match '(?i)^\s*(?:"[^"]+"|\S+)\s+"?(?<root>[A-Z]:\\.+)\\app\\versions\\\d+\.\d+\.\d+\\dist-electron\\daemon\.cjs"?\s*$') {
        $state = Join-Path $Matches.root 'app\.run\serv.json'
        if (-not (Test-Path -LiteralPath $state)) { throw 'Crew server is starting or stopping. Retry when it settles.' }
        $control = Get-Content -Raw -LiteralPath $state | ConvertFrom-Json
        if ([int]$control.pid -ne $parentId -or $control.nonce -cnotmatch '^[a-f0-9]{32}$') { throw 'Crew server control file does not match the running server.' }
        [IO.File]::WriteAllText("$state.stop", [string]$control.nonce)
    } else {
        # Closing the verified bootstrap disconnects its IPC; the daemon then shuts itself down.
        if (-not $parent.HasExited) { $parent.Kill() }
    }

    if (-not $daemon.WaitForExit(10000) -or -not $parent.WaitForExit(5000)) {
        throw 'Existing Crew server did not exit. A second server was not started.'
    }
    Write-Host 'Previous BDDevCrew server stopped.'
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
