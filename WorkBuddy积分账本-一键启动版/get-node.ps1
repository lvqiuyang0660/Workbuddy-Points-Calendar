$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$dest = Join-Path $PSScriptRoot '.node-runtime'
$nodeExe = Join-Path $dest 'node.exe'
if (Test-Path $nodeExe) { exit 0 }

# 官方 + 国内镜像，依次尝试
$mirrors = @(
  'https://nodejs.org/dist/',
  'https://npmmirror.com/mirrors/node/',
  'https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/'
)

# 取最新 LTS 版本号
$ver = $null
foreach ($m in $mirrors) {
  try {
    $idx = Invoke-RestMethod -Uri ($m + 'index.json') -TimeoutSec 15
    $lts = $idx | Where-Object { $_.lts -ne $false } | Select-Object -First 1
    if ($lts) { $ver = $lts.version; break }
  } catch { }
}
if (-not $ver) { throw '无法获取 Node.js LTS 版本信息（网络不可用）' }

# 判断架构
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
    Write-Host "  正在下载 Node.js $ver ($arch) ..."
    Invoke-WebRequest -Uri ($m + "$ver/$name.zip") -OutFile $tmp -TimeoutSec 300
    $downloaded = $true
    break
  } catch { }
}
if (-not $downloaded) { throw 'Node.js 下载失败，请检查网络连接' }

$extract = Join-Path $env:TEMP ("wb-node-" + $ver + "-" + $arch)
try {
  Write-Host '  正在解压...'
  if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($tmp, $extract)
  $src = Join-Path $extract $name
  if (-not (Test-Path (Join-Path $src 'node.exe'))) { throw '解压结果异常：未找到 node.exe' }

  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Copy-Item -Path (Join-Path $src 'node.exe') -Destination $nodeExe -Force
  Get-ChildItem -Path $src -Filter '*.dll' | ForEach-Object {
    Copy-Item -Path $_.FullName -Destination (Join-Path $dest $_.Name) -Force
  }

  & $nodeExe -v | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'node.exe 校验失败' }
  Write-Host "  Node.js $ver 已就绪。"
} finally {
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  Remove-Item $extract -Recurse -Force -ErrorAction SilentlyContinue
}
