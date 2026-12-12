# Creates deploy/takefive-deploy.tar.gz from the last commit (no .env, certificates or node_modules)
# and prints the commands to upload it.  Usage:  powershell -File deploy/pack.ps1 [-Server 1.2.3.4]
param([string]$Server = "<server-ip>")
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
if (git status --porcelain --untracked-files=no) { Write-Warning "There are uncommitted changes; they will NOT be included. Commit first." }
$out = "deploy/takefive-deploy.tar.gz"
git archive --format=tar.gz -o $out HEAD
$size = [math]::Round((Get-Item $out).Length / 1MB, 1)
Write-Host "Created $out ($size MB) from commit $(git rev-parse --short HEAD)" -ForegroundColor Green
Write-Host ""
Write-Host "Upload it to the server:" -ForegroundColor Cyan
Write-Host "  scp $out root@${Server}:/root/"
Write-Host "First time on the server:" -ForegroundColor Cyan
Write-Host "  mkdir -p /opt/takefive/app && tar -xzf /root/takefive-deploy.tar.gz -C /opt/takefive/app && bash /opt/takefive/app/deploy/setup.sh"
Write-Host "Later updates:" -ForegroundColor Cyan
Write-Host "  tf update /root/takefive-deploy.tar.gz"
