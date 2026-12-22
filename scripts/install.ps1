param(
    [string]$InstallDir,
    [string]$LocalZip,
    [switch]$StartDaemon,
    [switch]$AutoStart,
    [switch]$NoShortcuts,
    [switch]$SkipUpdate,
    [switch]$SkipUninstallReg
)

# Scope helpers/preferences to this invocation, including when run via irm | iex.
& {
    param($InstallDir, $LocalZip, $StartDaemon, $AutoStart, $NoShortcuts, $SkipUpdate, $SkipUninstallReg)
    $ErrorActionPreference = 'Stop'
    if ($env:OS -ne 'Windows_NT') { throw 'BDDevCrew portable requires Windows.' }
    # Rust portable layout: BDDevCrew.exe (launcher) + BDDC-Runner.exe (Tauri UI + daemon).
    # No Electron runtime download and no start_serv.bat; daemon mode is BDDevCrew.exe --serv.
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

    # Share these safety checks with the generated, standalone uninstaller.
    $common = {
        $uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\BDDevCrew'
        $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

        function Get-FullFilePath([string]$Path) {
            $provider = $null
            $drive = $null
            $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path, [ref]$provider, [ref]$drive)
            if ($provider.Name -ne 'FileSystem') { throw "Expected a filesystem path: $Path" }
            $full = [IO.Path]::GetFullPath($full)
            if ($full -eq [IO.Path]::GetPathRoot($full)) { return $full }
            return $full.TrimEnd('\')
        }

        function Test-Within([string]$Path, [string]$Root) {
            return $Path.Equals($Root, [StringComparison]::OrdinalIgnoreCase) -or
                $Path.StartsWith(($Root.TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase)
        }

        function Assert-PlainPath([string]$Path) {
            for ($part = $Path; $part; $part = [IO.Path]::GetDirectoryName($part)) {
                $item = Get-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
                # Reject aliases before comparing paths or removing directories.
                if ($item -and (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
                    ($item.Name -ne [IO.Path]::GetFileName($part) -and $part -ne [IO.Path]::GetPathRoot($part)))) {
                    throw "Linked or aliased paths are not supported: $part"
                }
            }
        }

        function Assert-InstallPath([string]$Root) {
            if ($Root -eq [IO.Path]::GetPathRoot($Root)) { throw "Cannot install at a volume root: $Root" }
            Assert-PlainPath $Root
            # .BDDevCrew 전체(logs/settings/data/del 포함)가 보호 경로다.
            $profiles = @(Join-Path $env:USERPROFILE '.BDDevCrew')
            if ($env:BDDEVCREW_HOME) { $profiles += $env:BDDEVCREW_HOME }
            foreach ($profileDir in $profiles) {
                $profilePath = Get-FullFilePath $profileDir
                Assert-PlainPath $profilePath
                if ((Test-Within $profilePath $Root) -or (Test-Within $Root $profilePath)) {
                    throw "Install directory overlaps protected BDDevCrew data: $profilePath"
                }
            }
        }

        function Assert-InstallTree([string]$Root) {
            if (-not (Test-Path -LiteralPath $Root)) { return }
            if (-not [IO.Directory]::Exists($Root)) { throw "Not an install directory: $Root" }
            $known = @('BDDevCrew.exe', 'BDDC-Runner.exe', 'WebView2Loader.dll', 'start_serv.bat', 'LICENSE', 'README.md', 'app', 'assets', 'Electron', 'uninstall.ps1')
            $pending = [Collections.Generic.Stack[string]]::new()
            $pending.Push($Root)
            while ($pending.Count) {
                $dir = $pending.Pop()
                foreach ($item in Get-ChildItem -LiteralPath $dir -Force) {
                    if ($dir -eq $Root -and $item.Name -notin $known) { throw "Unexpected file in install directory: $($item.FullName)" }
                    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked file in install directory: $($item.FullName)" }
                    if ($item.PSIsContainer) { $pending.Push($item.FullName) }
                }
            }
            # Permit a clean directory or the launcher's existing Electron cache only.
            $payload = @(Get-ChildItem -LiteralPath $Root -Force | Where-Object Name -ne 'Electron')
            if ($payload.Count -and -not ([IO.File]::Exists((Join-Path $Root 'BDDevCrew.exe')) -and
                [IO.File]::Exists((Join-Path $Root 'app\current.txt')) -and
                ([IO.File]::Exists((Join-Path $Root 'start_serv.bat')) -or
                 [IO.File]::Exists((Join-Path $Root 'BDDC-Runner.exe'))))) {
                throw "Directory does not contain a recognized portable installation: $Root"
            }
        }

        function Enter-InstallLock([string]$Root) {
            $sha = [Security.Cryptography.SHA256]::Create()
            try { $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Root.ToLowerInvariant())) }
            finally { $sha.Dispose() }
            $id = [BitConverter]::ToString($hash, 0, 16).Replace('-', '').ToLowerInvariant()
            # Same launch mutex as the portable launcher. Do not swap under a normal in-flight update.
            $mutex = [Threading.Mutex]::new($false, "Local\BDDevCrew-$id")
            try {
                try { $owned = $mutex.WaitOne(45000) }
                catch [Threading.AbandonedMutexException] { $owned = $true }
                if (-not $owned) { throw 'BDDevCrew is starting or updating. Retry when it settles.' }
                return $mutex
            } catch { $mutex.Dispose(); throw }
        }

        function Stop-InstalledCrew([string]$Root) {
            if (-not [IO.File]::Exists((Join-Path $Root 'BDDevCrew.exe'))) { return }
            $appPattern = [regex]::Escape((Join-Path $Root 'app\versions\')) + '\d+\.\d+\.\d+(?:\\dist-electron\\bootstrap\.cjs)?'
            $argPattern = '^\s*(?:"[^"]+"|\S+)\s+(?:"(?<app>' + $appPattern + ')"|(?<app>' + $appPattern + '))(?=\s|$)'
            $cache = Join-Path $env:LOCALAPPDATA 'BDDevCrew\Electron'
            $launcher = Join-Path $Root 'BDDevCrew.exe'
            $delegatedPattern = '^' + [regex]::Escape((Join-Path $Root 'app\versions\')) + '\d+\.\d+\.\d+\\crew-launcher\.exe$'
            $timer = [Diagnostics.Stopwatch]::StartNew()
            do {
                $remaining = @(Get-CimInstance Win32_Process -Filter "Name='BDDevCrew.exe' OR Name='BDDC-Runner.exe' OR Name='crew-launcher.exe' OR Name='electron.exe'" | Where-Object {
                    $_.ExecutablePath -and ($_.ExecutablePath -eq $launcher -or $_.ExecutablePath -match $delegatedPattern -or
                        ($_.Name -in 'BDDevCrew.exe', 'BDDC-Runner.exe', 'crew-launcher.exe' -and (Test-Within $_.ExecutablePath $Root)) -or
                        ($_.Name -eq 'electron.exe' -and (Test-Within $_.ExecutablePath $cache) -and $_.CommandLine -match $argPattern))
                })
                if (-not $remaining.Count) { return }
                foreach ($mode in 'ui', 'serv') {
                    $statePath = Join-Path $Root "app\.run\$mode.json"
                    if (-not [IO.File]::Exists($statePath)) { continue }
                    try { $state = [IO.File]::ReadAllText($statePath) | ConvertFrom-Json }
                    catch { continue } # The instance may be exiting and removing its state.
                    $target = $remaining | Where-Object { $_.Name -eq 'electron.exe' -and $_.ProcessId -eq $state.pid } | Select-Object -First 1
                    if (-not $target -or $state.nonce -cnotmatch '^[a-f0-9]{32}$') { continue }
                    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
                    if ((Invoke-CimMethod -InputObject $target -MethodName GetOwnerSid -ErrorAction SilentlyContinue).Sid -ne $me) { continue }
                    $stopFile = "$statePath.stop"
                    if (-not [IO.File]::Exists($stopFile)) {
                        # Publish a complete nonce atomically, without overwriting any existing file/link.
                        $temp = "$stopFile.$([guid]::NewGuid().ToString('N'))"
                        $file = [IO.File]::Open($temp, [IO.FileMode]::CreateNew)
                        try {
                            try {
                                $bytes = [Text.Encoding]::ASCII.GetBytes($state.nonce)
                                $file.Write($bytes, 0, $bytes.Length)
                            } finally { $file.Dispose() }
                            [IO.File]::Move($temp, $stopFile)
                        } finally { [IO.File]::Delete($temp) }
                    }
                }
                Start-Sleep -Milliseconds 250
            } while ($timer.Elapsed.TotalSeconds -lt 15)
            throw 'BDDevCrew did not shut down safely. Close its app/daemon and retry; no process was forced to exit.'
        }

        function Get-CrewLinks([string]$Root) {
            foreach ($folder in 'Programs', 'DesktopDirectory') {
                $dir = [Environment]::GetFolderPath($folder)
                if (-not $dir) { continue }
                @{ Path = (Join-Path $dir 'BDDevCrew.lnk'); Target = (Join-Path $Root 'BDDevCrew.exe'); Arguments = '' }
                @{ Path = (Join-Path $dir 'BDDevCrew Daemon.lnk'); Target = (Join-Path $Root 'BDDevCrew.exe'); Arguments = '--serv' }
            }
        }
    }
    . $common

    function Test-InstallWrite([string]$Root) {
        # Directory moves require write access to the parent, even when Root exists.
        $parent = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Root)).FullName
        $probeDir = Join-Path $parent ('.bddc-write-' + [guid]::NewGuid().ToString('N'))
        $null = [IO.Directory]::CreateDirectory($probeDir)
        try {
            foreach ($dir in @($probeDir) + @(if ([IO.Directory]::Exists($Root)) { $Root })) {
                $probe = Join-Path $dir ('.bddc-write-' + [guid]::NewGuid().ToString('N'))
                $file = [IO.File]::Open($probe, [IO.FileMode]::CreateNew)
                try { $file.WriteByte(0) } finally { $file.Dispose(); [IO.File]::Delete($probe) }
            }
        } finally { [IO.Directory]::Delete($probeDir) }
    }

    function Get-ReleaseAssetUri($Asset) {
        $uri = [uri]$Asset.browser_download_url
        if ($uri.Scheme -ne 'https' -or $uri.Host -ne 'github.com' -or
            -not $uri.AbsolutePath.StartsWith('/badung2/BDDevCrew/releases/download/', [StringComparison]::Ordinal)) {
            throw "Unexpected release asset download URL: $($Asset.name)"
        }
        return $uri
    }

    function Assert-PortableZipHash([string]$Zip, $Release, $Asset) {
        if ($Asset.digest) {
            if ($Asset.digest -notmatch '\Asha256:([a-f0-9]{64})\z') { throw 'Invalid portable ZIP asset digest.' }
            $expected = $Matches[1]
        } else {
            $checksum = $Release.assets | Where-Object name -CEQ "$($Asset.name).sha256" | Select-Object -First 1
            if (-not $checksum) {
                Write-Warning 'No SHA-256 checksum is available for this portable ZIP; download integrity was not verified.'
                return
            }
            $checksumPath = "$Zip.sha256"
            Invoke-WebRequest -Uri (Get-ReleaseAssetUri $checksum) -UseBasicParsing -OutFile $checksumPath -TimeoutSec 60
            $text = [IO.File]::ReadAllText($checksumPath).Trim()
            $pattern = '\A([a-f0-9]{64})(?:[ \t]+\*?' + [regex]::Escape($Asset.name) + ')?\z'
            if ($text -notmatch $pattern) { throw 'Invalid portable ZIP SHA-256 checksum file.' }
            $expected = $Matches[1]
        }
        $actual = (Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash
        if ($actual -ne $expected) { throw "Portable ZIP SHA-256 mismatch: expected $expected; got $actual." }
    }

    function Save-PortableZip([string]$Destination) {
        $ProgressPreference = 'SilentlyContinue'
        $headers = @{ 'User-Agent' = 'BDDevCrew Windows Installer'; Accept = 'application/vnd.github+json' }
        $endpoint = 'https://api.github.com/repos/badung2/BDDevCrew/releases?per_page=100'
        for ($page = 1; $page -le 10; $page++) {
            $releases = Invoke-RestMethod -Uri "$endpoint&page=$page" -Headers $headers -TimeoutSec 60
            if (-not $releases) { break }
            foreach ($release in $releases) {
                if ($release.draft -or $release.prerelease) { continue }
                foreach ($asset in $release.assets) {
                    if ($asset.name -notmatch '^BDDevCrew-portable-.+-win-x64\.zip$') { continue }
                    $uri = Get-ReleaseAssetUri $asset
                    Write-Host "Downloading portable base $($release.tag_name): $($asset.name)"
                    Invoke-WebRequest -Uri $uri -UseBasicParsing -OutFile $Destination -TimeoutSec 600
                    Assert-PortableZipHash $Destination $release $asset
                    return
                }
            }
        }
        throw 'No Windows x64 portable ZIP was found in the first 10 pages of GitHub releases.'
    }

    function Expand-PortableZip([string]$Zip, [string]$Destination) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
        try {
            foreach ($entry in $archive.Entries) {
                $name = $entry.FullName.Replace('\', '/').TrimEnd('/')
                foreach ($part in ($name -split '/')) {
                    if (-not $part -or $part -match '[<>:"|?*\x00-\x1f]|[ .]$' -or
                        $part -match '^(?:CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|$)') {
                        throw "Unsafe ZIP entry: $($entry.FullName)"
                    }
                }
            }
            # Extract the same open archive. .NET creates regular files and rejects duplicate files.
            [IO.Compression.ZipFileExtensions]::ExtractToDirectory($archive, $Destination)
        } finally { $archive.Dispose() }
        Assert-InstallTree $Destination
        foreach ($file in 'BDDevCrew.exe', 'BDDC-Runner.exe', 'WebView2Loader.dll', 'app\current.txt') {
            if (-not [IO.File]::Exists((Join-Path $Destination $file))) { throw "Portable ZIP is missing $file" }
        }
        if (-not [IO.File]::Exists((Join-Path $Destination 'app\baseline.txt'))) {
            throw 'Portable ZIP is missing app\baseline.txt.'
        }
        if (Test-Path -LiteralPath (Join-Path $Destination 'uninstall.ps1')) { throw 'Portable ZIP contains an unexpected uninstaller.' }
    }

    # Keep the source ASCII so both Windows PowerShell -File and a raw HTTP pipeline decode it identically.
    $preservedText = ('"\uae30\uc874 \uc124\uc815\u00b7\ub370\uc774\ud130 \uc720\uc9c0\ub428"' | ConvertFrom-Json)
    $newText = ('"\uc2e0\uaddc \uc124\uce58"' | ConvertFrom-Json)
    $installText = ('"BDDevCrew \uc124\uce58 \uacbd\ub85c"' | ConvertFrom-Json)
    $fallbackText = ('"\uae30\ubcf8 \uacbd\ub85c\uc5d0 \uc4f8 \uc218 \uc5c6\uc5b4 \ub2e4\uc74c \uacbd\ub85c\uc5d0 \uc124\uce58\ud569\ub2c8\ub2e4:"' | ConvertFrom-Json)
    $profilePath = if ($env:BDDEVCREW_HOME) { Get-FullFilePath $env:BDDEVCREW_HOME } else { Join-Path $env:USERPROFILE '.BDDevCrew' }
    $hasProfile = Test-Path -LiteralPath $profilePath
    if ($InstallDir) {
        $root = Get-FullFilePath $InstallDir
        Assert-InstallPath $root
        Test-InstallWrite $root
    } else {
        $root = 'C:\BDDevCrew'
        Assert-InstallPath $root
        try { Test-InstallWrite $root }
        catch [UnauthorizedAccessException], [IO.IOException], [Security.SecurityException] {
            $root = Get-FullFilePath (Join-Path $env:LOCALAPPDATA 'BDDevCrew')
            Write-Host "C:\BDDevCrew - $fallbackText $root"
            Assert-InstallPath $root
            Test-InstallWrite $root
        }
    }

    $uninstaller = {
        $ErrorActionPreference = 'Stop'
        $root = Get-FullFilePath $PSScriptRoot
        Assert-InstallPath $root
        $lock = Enter-InstallLock $root
        try {
            Assert-InstallTree $root
            Stop-InstalledCrew $root
            # A console launched from inside the install tree can keep it open.
            $parent = [IO.Path]::GetDirectoryName($root)
            Set-Location -LiteralPath $parent
            if (Test-Within ([Environment]::CurrentDirectory) $root) { [Environment]::CurrentDirectory = $parent }
            Remove-Item -LiteralPath $root -Recurse -Force
            $shell = $null
            foreach ($link in Get-CrewLinks $root) {
                if (-not [IO.File]::Exists($link.Path)) { continue }
                if (-not $shell) { $shell = New-Object -ComObject WScript.Shell }
                if ($shell.CreateShortcut($link.Path).TargetPath -eq $link.Target) { Remove-Item -LiteralPath $link.Path -Force }
            }
            $entry = Get-ItemProperty -LiteralPath $uninstallKey -ErrorAction SilentlyContinue
            if ($entry.InstallLocation -eq $root) { Remove-Item -LiteralPath $uninstallKey -Recurse }
            $run = Get-ItemProperty -LiteralPath $runKey -Name BDDevCrewDaemon -ErrorAction SilentlyContinue
            if ($run.BDDevCrewDaemon -eq ('"{0}" --serv' -f (Join-Path $root 'BDDevCrew.exe'))) {
                Remove-ItemProperty -LiteralPath $runKey -Name BDDevCrewDaemon
            }
            Write-Host 'BDDevCrew removed. User settings and data preserved.'
        } finally { $lock.ReleaseMutex(); $lock.Dispose() }
    }

    $lock = Enter-InstallLock $root
    try {
        Assert-InstallTree $root
        $stage = Join-Path ([IO.Path]::GetDirectoryName($root)) ('.bddc-stage-' + [guid]::NewGuid().ToString('N'))
        $incoming = Join-Path $stage 'portable'
        $previous = Join-Path $stage 'previous'
        $keepPrevious = $false
        $null = [IO.Directory]::CreateDirectory($stage)
        try {
            $zip = if ($LocalZip) { Get-FullFilePath $LocalZip } else { Join-Path $stage 'portable.zip' }
            if (-not $LocalZip) { Save-PortableZip $zip }
            Expand-PortableZip $zip $incoming
            [IO.File]::WriteAllText((Join-Path $incoming 'uninstall.ps1'), ($common.ToString() + [Environment]::NewLine + $uninstaller.ToString()), [Text.Encoding]::UTF8)
            Stop-InstalledCrew $root
            Assert-InstallTree $root
            if ([IO.Directory]::Exists($root)) { [IO.Directory]::Move($root, $previous); $keepPrevious = $true }
            try {
                # Keep the launcher's runtime cache when replacing its LOCALAPPDATA install.
                $oldCache = Join-Path $previous 'Electron'
                $newCache = Join-Path $incoming 'Electron'
                $movedCache = [IO.Directory]::Exists($oldCache)
                if ($movedCache) { [IO.Directory]::Move($oldCache, $newCache) }
                [IO.Directory]::Move($incoming, $root)
                $keepPrevious = $false
            } catch {
                if ($keepPrevious) {
                    if ($movedCache -and -not [IO.Directory]::Exists($oldCache) -and [IO.Directory]::Exists($newCache)) {
                        [IO.Directory]::Move($newCache, $oldCache)
                    }
                    [IO.Directory]::Move($previous, $root)
                    $keepPrevious = $false
                }
                throw
            }
        } finally {
            if ($keepPrevious) { Write-Warning "Could not restore previous installation. Backup retained at $previous" }
            else {
                try { Remove-Item -LiteralPath $stage -Recurse -Force }
                catch { Write-Warning "Could not remove installer staging directory: $stage" }
            }
        }

        $exe = Join-Path $root 'BDDevCrew.exe'
        if (-not $SkipUpdate) {
            # Rust launcher --update restarts the app after updating, so the installer
            # deliberately does not invoke it. The portable ZIP is the current baseline;
            # newer signed patches are offered by the in-app version check.
            Write-Host 'Signed patch updates are checked in the app (version check / update button).'
        }
        if (-not $NoShortcuts) {
            $shell = New-Object -ComObject WScript.Shell
            foreach ($link in Get-CrewLinks $root) {
                $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($link.Path))
                $shortcut = $shell.CreateShortcut($link.Path)
                $shortcut.TargetPath = $link.Target
                $shortcut.Arguments = $link.Arguments
                $shortcut.WorkingDirectory = $root
                $shortcut.IconLocation = "$exe,0"
                $shortcut.Save()
            }
        }
        if (-not $SkipUninstallReg) {
            $null = New-Item -Path $uninstallKey -Force
            $command = '"{0}" -NoProfile -File "{1}"' -f (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'), (Join-Path $root 'uninstall.ps1')
            $version = [IO.File]::ReadAllText((Join-Path $root 'app\current.txt')).Trim()
            foreach ($value in @{ DisplayName = 'BDDevCrew'; Publisher = 'BDDevCrew'; DisplayVersion = $version;
                InstallLocation = $root; DisplayIcon = $exe; UninstallString = $command }.GetEnumerator()) {
                $null = New-ItemProperty -LiteralPath $uninstallKey -Name $value.Key -Value $value.Value -PropertyType String -Force
            }
        }
        if ($AutoStart) {
            if (-not (Test-Path -LiteralPath $runKey)) { $null = New-Item -Path $runKey -Force }
            $null = New-ItemProperty -LiteralPath $runKey -Name BDDevCrewDaemon -Value ('"{0}" --serv' -f $exe) -PropertyType String -Force
        }
        Write-Host "${installText}: $root"
        if ($hasProfile) { Write-Host "${preservedText}: $profilePath" }
        else { Write-Host "${newText}: $profilePath" }
    } finally { $lock.ReleaseMutex(); $lock.Dispose() }

    if ($StartDaemon) { Start-Process -FilePath $exe -ArgumentList '--serv' -WorkingDirectory $root -WindowStyle Hidden }
} $InstallDir $LocalZip $StartDaemon $AutoStart $NoShortcuts $SkipUpdate $SkipUninstallReg
