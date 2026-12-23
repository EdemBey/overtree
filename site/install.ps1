# Installs the latest overtree release on Windows:
#   irm https://edembey.github.io/overtree/install.ps1 | iex
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # Windows PowerShell's progress bar slows a download to a crawl
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 # older Windows 10
$release = Invoke-RestMethod 'https://api.github.com/repos/EdemBey/overtree/releases/latest'
$asset = $release.assets | Where-Object name -like '*-setup.exe' | Select-Object -First 1
if (-not $asset) { throw 'No Windows installer in the latest release' }
$file = Join-Path $env:TEMP $asset.name
Write-Host "==> Downloading $($asset.name)" -ForegroundColor Green
Invoke-WebRequest $asset.browser_download_url -OutFile $file -UseBasicParsing
Write-Host '==> Installing' -ForegroundColor Green
$run = Start-Process $file -ArgumentList '/S' -Wait -PassThru # NSIS silent install, for the current user
Remove-Item $file
if ($run.ExitCode -ne 0) { throw "The installer failed (exit code $($run.ExitCode))" }
if (-not (Get-Command latexmk -ErrorAction SilentlyContinue)) {
  Write-Host '==> overtree needs TeX Live or MiKTeX with latexmk: https://github.com/EdemBey/overtree#requirements' -ForegroundColor Yellow
}
Write-Host '==> Done. Start overtree from the Start menu.' -ForegroundColor Green
