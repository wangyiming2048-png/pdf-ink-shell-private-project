$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ZipUrl = "https://github.com/skywind3000/ECDICT/releases/download/1.0.28/ecdict-sqlite-28.zip"
$ZipPath = Join-Path $ScriptDir "ecdict-sqlite-28.zip"
$ExtractDir = Join-Path $ScriptDir "_ecdict_tmp"
$TargetDb = Join-Path $ScriptDir "ecdict.db"

if (Test-Path $TargetDb) {
    $sizeMB = [math]::Round((Get-Item $TargetDb).Length / 1MB, 1)
    Write-Host "[OK] ecdict.db already exists ($sizeMB MB) at: $TargetDb" -ForegroundColor Green
    exit 0
}

Write-Host "Downloading ECDICT SQLite (v1.0.28, ~240 MB compressed)..." -ForegroundColor Cyan
Write-Host "Source: $ZipUrl"

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $ProgressPreference = 'Continue'
    Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath -UseBasicParsing

    Write-Host "Extracting SQLite database..." -ForegroundColor Cyan
    if (Test-Path $ExtractDir) { Remove-Item -Recurse -Force $ExtractDir }
    Expand-Archive -Path $ZipPath -DestinationPath $ExtractDir -Force

    $DbFile = Get-ChildItem -Path $ExtractDir -Recurse -File | Where-Object { $_.Extension -match '^\.(db|sqlite)$' } | Select-Object -First 1
    if (-not $DbFile) {
        throw "Could not find .db / .sqlite file inside downloaded archive."
    }

    Move-Item -Path $DbFile.FullName -Destination $TargetDb -Force
    $finalMB = [math]::Round((Get-Item $TargetDb).Length / 1MB, 1)
    Write-Host ""
    Write-Host "[OK] Offline ECDICT installed successfully ($finalMB MB)!" -ForegroundColor Green
    Write-Host "  Path: $TargetDb"
    Write-Host "  Refresh your PDF tab in Chrome to enable 0ms offline dictionary lookup." -ForegroundColor Yellow
}
finally {
    if (Test-Path $ZipPath) { Remove-Item -Force $ZipPath }
    if (Test-Path $ExtractDir) { Remove-Item -Recurse -Force $ExtractDir }
}
