# Windows PowerShell 5.1 or PowerShell 7. No elevation or Git Bash required.
& {
    $ErrorActionPreference = 'Stop'
    $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($arch -ne 'AMD64') { throw 'Portal for Windows requires an x64 PC.' }

    $version = 'v0.5.4'
    $expected = 'fcd6dca2cd6a3ba093777cb1561d8e5fadbf5d3b041a113f6b74cf45ee6f1a23'
    $previous = @(
        '5c6e5aa1b418328fd4028b36273f8b66adf963fc6ab6e9af1e7b234a3f02f1dc'
        '4352db02c0d999732764f6564ebc6e913ba3c803e030f769d70a6106587bcdf7'
        '9ef3b3999ca80f49524287fc2940a93a7814b87bb8d07dc5c8d8ae3c318b1beb'
        'e7b7270d4a1a84b4d6750f6af76cd3adf5418d25f9b3b0b52579a22479eea8e0'
        '4cd097a9ed217a70a718682dfe0c7c4a5035f11aee4b1706e1d97e1155274ba4'
        'caaf7055e072ad31fd3c079bbd4a18a4a987b6d462b23d83c1a4c846f1a2fdd9'
        '88985b73faa72adeb388628a831dd95e4624be3b3ccc1a3f81280f98408be972'
    )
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
            if ($copy -and $previous -notcontains $old) { throw "Refusing to overwrite $dest" }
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
