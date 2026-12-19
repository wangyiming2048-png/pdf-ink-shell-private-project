param(
    [string]$ExtensionId
)

$ErrorActionPreference = "Stop"

if (-not $ExtensionId) {
    Write-Host "Please load extension/dist in chrome://extensions (Developer Mode), then copy its 32-char Extension ID." -ForegroundColor Cyan
    $ExtensionId = Read-Host "Enter Chrome Extension ID"
}

$ExtensionId = $ExtensionId.Trim()
if ($ExtensionId -notmatch '^[a-p]{32}$') {
    Write-Warning "Extension ID '$ExtensionId' does not match standard 32 lowercase [a-p] Chrome ID format. Continuing anyway..."
}

$HostName = "com.local.pdfinkbridge"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RunBatPath = Join-Path $ScriptDir "run_host.bat"
$ManifestPath = Join-Path $ScriptDir "$HostName.json"

$ManifestObj = [ordered]@{
    name            = $HostName
    description     = "Chrome PDF Ink Bridge Native Messaging Host (Atomic In-Place PDF Save)"
    path            = $RunBatPath
    type            = "stdio"
    allowed_origins = @(
        "chrome-extension://$ExtensionId/"
    )
}

$ManifestJson = $ManifestObj | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($ManifestPath, $ManifestJson, (New-Object System.Text.UTF8Encoding($false)))

$RegPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
New-Item -Path $RegPath -Force | Out-Null
Set-ItemProperty -Path $RegPath -Name "(Default)" -Value $ManifestPath

Write-Host ""
Write-Host "[OK] Native Messaging Host registered successfully!" -ForegroundColor Green
Write-Host "  Manifest : $ManifestPath"
Write-Host "  Registry : $RegPath"
Write-Host "  Origin   : chrome-extension://$ExtensionId/"
Write-Host ""
Write-Host "Reminder: In chrome://extensions -> Details, make sure 'Allow access to file URLs' is turned ON." -ForegroundColor Yellow
