$ErrorActionPreference = "Stop"
$HostName = "com.local.pdfinkbridge"
$RegPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"

if (Test-Path $RegPath) {
    Remove-Item -Path $RegPath -Recurse -Force
    Write-Host "[OK] Removed registry key: $RegPath" -ForegroundColor Green
} else {
    Write-Host "Registry key not found: $RegPath" -ForegroundColor Yellow
}
