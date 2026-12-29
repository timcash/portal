# Windows PowerShell 5.1 or PowerShell 7. No elevation or Git Bash required.
& {
    $ErrorActionPreference = 'Stop'
    $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($arch -ne 'AMD64') { throw 'Portal for Windows requires an x64 PC.' }

    $version = 'v0.3.0'
    $expected = '805b032696e70f1f56bbef9eaca9a6fe716b020eed4b15aa2ce455fe48878399'
    $previous = '5c6e5aa1b418328fd4028b36273f8b66adf963fc6ab6e9af1e7b234a3f02f1dc'
    $url = "https://github.com/timcash/portal/releases/download/$version/portal-windows-x64.zip"
    $root = if ($env:PORTAL_HOME) { $env:PORTAL_HOME } else { Join-Path $env:LOCALAPPDATA 'Programs\Portal' }
    $bin = Join-Path $root 'bin'
    $dest = Join-Path $bin 'portal.exe'
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
    $null = New-Item -ItemType Directory -Path $tmp
    try {
        $zip = Join-Path $tmp 'portal.zip'
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
        if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) {
            throw 'Portal archive SHA-256 mismatch.'
        }
        Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
        $exe = Join-Path $tmp 'portal.exe'
        $null = New-Item -ItemType Directory -Path $bin -Force
        $copy = $true
        if (Test-Path -LiteralPath $dest) {
            if ((Get-Item -LiteralPath $dest).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Refusing to overwrite a link at $dest"
            }
            $old = (Get-FileHash -LiteralPath $dest).Hash
            $copy = $old -ne (Get-FileHash -LiteralPath $exe).Hash
            if ($copy -and $old -ne $previous) { throw "Refusing to overwrite $dest" }
        }
        Copy-Item -LiteralPath (Join-Path $tmp 'licenses'),(Join-Path $tmp 'NATIVE.md') -Destination $root -Recurse -Force
        if ($copy) { Copy-Item -LiteralPath $exe -Destination $dest -Force }
        & $dest --help
        if ($LASTEXITCODE -ne 0) { throw "Portal failed its startup check ($LASTEXITCODE)." }
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force
    }
    if (!$env:PORTAL_HOME -and $env:PORTAL_NO_PROFILE -ne '1') {
        $userPath = [Environment]::GetEnvironmentVariable('Path','User')
        if (($userPath -split ';') -notcontains $bin) {
            [Environment]::SetEnvironmentVariable('Path',("$bin;$userPath").TrimEnd(';'),'User')
        }
    }
    if (($env:Path -split ';') -notcontains $bin) { $env:Path = "$bin;$env:Path" }
    Write-Host "Installed Portal in $bin"
}
