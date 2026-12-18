#Requires -Version 5.1
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()

$Repo = "henryyu333/CLUE"
$InstallDir = if ($env:CLUE_INSTALL_DIR) { $env:CLUE_INSTALL_DIR } else { Join-Path $env:USERPROFILE ".local\share\clue" }
$BinDir = if ($env:CLUE_BIN_DIR) { $env:CLUE_BIN_DIR } else { Join-Path $env:USERPROFILE ".local\bin" }
$ManagePath = $env:CLUE_MANAGE_PATH -ne "0"

function Fail([string]$Message) {
    [Console]::Error.WriteLine("Error: " + $Message)
    exit 1
}

function Fetch([string]$Url, [string]$Destination) {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Destination -TimeoutSec 120
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail "Git is required: https://git-scm.com" }

$Arch = $env:PROCESSOR_ARCHITECTURE
if ($env:PROCESSOR_ARCHITEW6432 -eq "ARM64") { $Arch = "ARM64" }
if ($Arch -eq "AMD64") { $Arch = "x64" }
elseif ($Arch -eq "ARM64") { $Arch = "arm64" }
else { Fail "Unsupported architecture: $Arch" }

if ($env:CLUE_VERSION) { $Version = $env:CLUE_VERSION }
else {
    $Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest"
    $Version = $Release.tag_name
}
if ($Version -notmatch '^v\d+\.\d+\.\d+$') { Fail "Invalid release version: $Version" }
$Name = $Version.Substring(1)
$Asset = "clue_${Name}_windows_${Arch}.zip"
$Base = if ($env:CLUE_RELEASE_BASE_URL) { $env:CLUE_RELEASE_BASE_URL } else { "https://github.com/$Repo/releases/download/$Version" }
$Temp = Join-Path $env:TEMP ("clue-install-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $Temp | Out-Null

try {
    $Archive = Join-Path $Temp $Asset
    $Manifest = Join-Path $Temp "SHA256SUMS"
    Fetch "$Base/$Asset" $Archive
    Fetch "$Base/SHA256SUMS" $Manifest
    $Expected = $null
    foreach ($Line in Get-Content $Manifest) {
        $Parts = $Line -split '\s+', 2
        if ($Parts.Count -eq 2 -and ($Parts[1].TrimStart('*') -eq $Asset)) { $Expected = $Parts[0]; break }
    }
    if (-not $Expected) { Fail "No checksum found for $Asset" }
    $Actual = (Get-FileHash $Archive -Algorithm SHA256).Hash
    if ($Actual -ne $Expected) { Fail "Checksum verification failed" }

    $Staging = Join-Path $Temp "package"
    New-Item -ItemType Directory -Path $Staging | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $Zip = [IO.Compression.ZipFile]::OpenRead($Archive)
    try {
        if ($Zip.Entries.Count -ne 1 -or $Zip.Entries[0].FullName -ne "clue.exe") { Fail "Archive must contain exactly one clue.exe file" }
    }
    finally { $Zip.Dispose() }
    Expand-Archive -LiteralPath $Archive -DestinationPath $Staging
    $Binary = Join-Path $Staging "clue.exe"
    if (-not (Test-Path $Binary)) { Fail "Archive does not contain clue.exe" }
    if ((Get-Item $Binary).PSIsContainer -or ((Get-Item $Binary).Attributes -band [IO.FileAttributes]::ReparsePoint)) { Fail "Archive executable must be a regular file" }

    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
    $Target = Join-Path $InstallDir $Version
    if (Test-Path $Target) {
        $Installed = Join-Path $Target "clue.exe"
        if (-not (Test-Path $Installed)) { Fail "Incomplete version directory: $Target" }
        if ((Get-FileHash $Binary).Hash -ne (Get-FileHash $Installed).Hash) { Fail "Cached executable differs from the verified download: $Installed" }
    }
    else {
        $StagedVersion = (& $Binary version | Out-String).Trim()
        if ($LASTEXITCODE -ne 0 -or $StagedVersion -ne "clue $Name") { Fail "Version mismatch: expected clue $Name, got $StagedVersion" }
        Move-Item -LiteralPath $Staging -Destination $Target
        $Installed = Join-Path $Target "clue.exe"
    }
    $ActualVersion = (& $Installed version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $ActualVersion -ne "clue $Name") { Fail "Version mismatch: expected clue $Name, got $ActualVersion" }

    $Link = Join-Path $BinDir "clue.exe"
    $HadLink = Test-Path $Link
    $Backup = $null
    $Replace = $true
    if ($HadLink) {
        $LinkHash = (Get-FileHash $Link).Hash
        $ManagedMatch = $null
        foreach ($Dir in Get-ChildItem -LiteralPath $InstallDir -Directory -Filter 'v*') {
            $Candidate = Join-Path $Dir.FullName 'clue.exe'
            if ((Test-Path $Candidate) -and (Get-FileHash $Candidate).Hash -eq $LinkHash) { $ManagedMatch = $Dir; break }
        }
        if (-not $ManagedMatch) { Fail "$Link is not a verified clue installation; move it aside before installing" }
        $Replace = $LinkHash -ne (Get-FileHash $Installed).Hash
        if ($Replace) {
            $Backup = "$Link.pre-$Name-$((Get-Date).ToString('yyyyMMddHHmmss')).exe"
            Copy-Item -LiteralPath $Link -Destination $Backup -Force
        }
    }
    if ($Replace) { Copy-Item -LiteralPath $Installed -Destination $Link -Force }

    if ($ManagePath) {
        $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
        if (($UserPath -split ';') -notcontains $BinDir) {
            [Environment]::SetEnvironmentVariable("Path", "$BinDir;$UserPath", "User")
        }
        $env:Path = "$BinDir;$env:Path"
    }

    Write-Output "Installed clue $Version"
    if ($env:CLUE_AUTO_SETUP -eq "1") {
        & $Installed setup --bin $Link --yes
        if ($LASTEXITCODE -ne 0) {
            Fail "clue setup is incomplete; clue remains installed and active. Fix the reported issue, then run: $Link setup"
        }
    }
    else {
        & $Installed setup --discover
        if ($LASTEXITCODE -ne 0) {
            Fail "clue setup is incomplete; clue remains installed and active. Fix the reported issue, then run: $Link setup"
        }
        Write-Output "clue is installed. Run 'clue setup' in your terminal to choose integrations, or 'clue setup --yes' to apply recommended defaults."
    }
}
finally {
    Remove-Item -LiteralPath $Temp -Recurse -Force -ErrorAction SilentlyContinue
}
