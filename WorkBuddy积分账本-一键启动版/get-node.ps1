$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$dest = Join-Path $PSScriptRoot '.node-runtime'
$nodeExe = Join-Path $dest 'node.exe'
if (Test-Path $nodeExe) { exit 0 }

# Official site first, then China mirrors
$mirrors = @(
  'https://nodejs.org/dist/',
  'https://npmmirror.com/mirrors/node/',
  'https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/'
)

# Pick the latest LTS version
$ver = $null
foreach ($m in $mirrors) {
  try {
    $idx = Invoke-RestMethod -Uri ($m + 'index.json') -TimeoutSec 15
    $lts = $idx | Where-Object { $_.lts -ne $false } | Select-Object -First 1
    if ($lts) { $ver = $lts.version; break }
  } catch { }
}
if (-not $ver) { throw 'Cannot retrieve Node.js LTS version (network unavailable)' }

# Detect architecture
$arch = 'x64'
if ([Environment]::Is64BitOperatingSystem) {
  $pa = $env:PROCESSOR_ARCHITEW6432
  if (-not $pa) { $pa = $env:PROCESSOR_ARCHITECTURE }
  if ($pa -eq 'ARM64') { $arch = 'arm64' }
} else {
  $arch = 'x86'
}

$name = "node-$ver-win-$arch"
$tmp = Join-Path $env:TEMP "$name.zip"
$downloaded = $false
foreach ($m in $mirrors) {
  try {
    Write-Host "  Downloading Node.js $ver ($arch) ..."
    Invoke-WebRequest -Uri ($m + "$ver/$name.zip") -OutFile $tmp -TimeoutSec 300
    $downloaded = $true
    break
  } catch { }
}
if (-not $downloaded) { throw 'Node.js download failed. Check your network connection.' }

$extract = Join-Path $env:TEMP ("wb-node-" + $ver + "-" + $arch)
try {
  Write-Host '  Extracting...'
  if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($tmp, $extract)
  $src = Join-Path $extract $name
  if (-not (Test-Path (Join-Path $src 'node.exe'))) { throw 'Unpack failed: node.exe not found' }

  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Copy-Item -Path (Join-Path $src 'node.exe') -Destination $nodeExe -Force
  Get-ChildItem -Path $src -Filter '*.dll' | ForEach-Object {
    Copy-Item -Path $_.FullName -Destination (Join-Path $dest $_.Name) -Force
  }

  & $nodeExe -v | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'node.exe verification failed' }
  Write-Host "  Node.js $ver ready."
} finally {
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  Remove-Item $extract -Recurse -Force -ErrorAction SilentlyContinue
}
