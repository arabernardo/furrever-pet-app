# Usage: .\scripts\make-latest-json.ps1 -Repo 'your-username/furrever-pet-app' -Notes 'What is new'
param(
  [Parameter(Mandatory = $true)][string]$Repo,
  [string]$Notes = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$dir = Join-Path $root 'src-tauri\target\release\bundle\nsis'
$exe = Get-ChildItem $dir -Filter "*_${version}_x64-setup.exe" | Select-Object -First 1
if (-not $exe) { throw "No installer for version $version in $dir. Run the build first." }
$sig = (Get-Content "$($exe.FullName).sig" -Raw).Trim()
# GitHub turns spaces in uploaded file names into dots
$assetName = $exe.Name -replace ' ', '.'
$latest = [ordered]@{
  version   = $version
  notes     = $Notes
  pub_date  = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  platforms = [ordered]@{
    'windows-x86_64' = [ordered]@{
      signature = $sig
      url       = "https://github.com/$Repo/releases/download/v$version/$assetName"
    }
  }
}
$out = Join-Path $dir 'latest.json'
# Write without a BOM: a BOM makes the updater fail to parse the file
[System.IO.File]::WriteAllText($out, ($latest | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding $false))
Write-Host "Wrote $out"