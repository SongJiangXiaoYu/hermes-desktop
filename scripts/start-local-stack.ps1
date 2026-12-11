<#
.SYNOPSIS
  在本机跑起「月牙桥边」商业化三件套:调度服务 + 模型集成平台 + 控制台。

.DESCRIPTION
  本机全链路演练用的脚本 —— 平台不部署在别处,就在你这台电脑上,
  于是「客户端 → Core → 调度服务 → 平台账本 → 控制台」整条链路都跑得通。

  起三个进程:
    router    apps/router/dist/router.js     端口 8787 —— 桌面端要连的就是它
    platform  apps/platform/dist/platform.js 端口 8788 —— 控制台 + 管理 API
    console   由 platform 进程自己伺服        http://127.0.0.1:8788/

  两个令牌:
    YUEYA_PLATFORM_TOKEN  平台管理令牌(你自己用,进控制台)
    YUEYA_ROUTER_TOKEN    调度服务运行态令牌(平台进程读熔断状态用)

.NOTES
  首次使用请先跑:
    npm run build --workspace=@hermes/router
    node apps/platform/scripts/build.mjs
#>
param(
  [string]$Db = "",
  [int]$RouterPort = 8787,
  [int]$PlatformPort = 8788,
  [string]$UpstreamKey = $env:YUEYA_UPSTREAM_KEY_MINIMAX
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path "$PSScriptRoot\..").Path
if (-not $Db) { $Db = Join-Path $repo "apps\router\data\router.db" }

Write-Host ''
Write-Host '  月牙桥边 · 本机全链路演练' -ForegroundColor Cyan
Write-Host '  --------------------------------------------' -ForegroundColor DarkGray

$routerBin = Join-Path $repo "apps\router\dist\router.js"
$platformBin = Join-Path $repo "apps\platform\dist\platform.js"
foreach ($b in @($routerBin, $platformBin)) {
  if (-not (Test-Path $b)) {
    Write-Host ("  缺构建产物: " + $b) -ForegroundColor Red
    Write-Host '  先跑 npm run build --workspace=@hermes/router 与 node apps/platform/scripts/build.mjs' -ForegroundColor Yellow
    exit 1
  }
}

if (-not $env:YUEYA_PLATFORM_TOKEN) {
  $env:YUEYA_PLATFORM_TOKEN = 'local-' + [guid]::NewGuid().ToString('N').Substring(0, 16)
  Write-Host '  本次会话生成了新的平台管理令牌' -ForegroundColor DarkGray
}
if (-not $env:YUEYA_ROUTER_TOKEN) {
  $env:YUEYA_ROUTER_TOKEN = 'live-' + [guid]::NewGuid().ToString('N').Substring(0, 16)
}
if (-not $env:YUEYA_PLATFORM_SECRET) { $env:YUEYA_PLATFORM_SECRET = "local-dev-secret" }
$env:YUEYA_ROUTER_URL = "http://127.0.0.1:$RouterPort"
if ($UpstreamKey) { $env:YUEYA_UPSTREAM_KEY_MINIMAX = $UpstreamKey }

New-Item -ItemType Directory -Force -Path (Split-Path $Db) | Out-Null
$logDir = Join-Path $repo 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

Write-Host ''
Write-Host '  起调度服务 ...' -ForegroundColor Green
$routerOut = Join-Path $logDir 'local-router.out.log'
$routerErr = Join-Path $logDir 'local-router.err.log'
$router = Start-Process -FilePath "node" -ArgumentList @($routerBin, "serve", "--port", "$RouterPort", "--db", $Db) -WorkingDirectory $repo -PassThru -WindowStyle Hidden -RedirectStandardOutput $routerOut -RedirectStandardError $routerErr

Write-Host '  起模型集成平台 ...' -ForegroundColor Green
$platformOut = Join-Path $logDir 'local-platform.out.log'
$platformErr = Join-Path $logDir 'local-platform.err.log'
$platform = Start-Process -FilePath "node" -ArgumentList @($platformBin, "serve", "--db", $Db, "--port", "$PlatformPort") -WorkingDirectory $repo -PassThru -WindowStyle Hidden -RedirectStandardOutput $platformOut -RedirectStandardError $platformErr

$ready = $false
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 300
  try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$PlatformPort/api/v1/health" -TimeoutSec 2
    if ($h.ok) { $ready = $true; break }
  } catch { }
}
if (-not $ready) {
  Write-Host '  平台没起来。看日志:' -ForegroundColor Red
  Get-Content $platformErr -Tail 15 -ErrorAction SilentlyContinue
  exit 1
}

Write-Host ''
Write-Host '  --------------------------------------------' -ForegroundColor DarkGray
Write-Host '  控制台(管理员可视化后台)' -ForegroundColor Cyan
Write-Host ('    http://127.0.0.1:' + $PlatformPort + '/') -ForegroundColor White
Write-Host ''
Write-Host '  桌面端要连的调度服务地址' -ForegroundColor Cyan
Write-Host ('    http://127.0.0.1:' + $RouterPort + '/v1') -ForegroundColor White
Write-Host ''
Write-Host '  平台管理令牌(进控制台用,只存在本次会话)' -ForegroundColor Cyan
Write-Host ('    ' + $env:YUEYA_PLATFORM_TOKEN) -ForegroundColor White
Write-Host ''
Write-Host '  账本文件' -ForegroundColor DarkGray
Write-Host ('    ' + $Db) -ForegroundColor DarkGray
Write-Host '  --------------------------------------------' -ForegroundColor DarkGray
Write-Host ''
Write-Host ('  PID: router=' + $router.Id + '  platform=' + $platform.Id) -ForegroundColor DarkGray
Write-Host ('  停止: Stop-Process -Id ' + $router.Id + ',' + $platform.Id) -ForegroundColor DarkGray
Write-Host ''
while ($true) {
  Start-Sleep -Seconds 2
  if (-not (Get-Process -Id $router.Id -ErrorAction SilentlyContinue)) {
    Write-Host '  调度服务退出了,平台一起收摊' -ForegroundColor Yellow
    Get-Content $routerErr -Tail 20 -ErrorAction SilentlyContinue
    Stop-Process -Id $platform.Id -ErrorAction SilentlyContinue
    break
  }
  if (-not (Get-Process -Id $platform.Id -ErrorAction SilentlyContinue)) {
    Write-Host '  平台退出了,调度服务一起收摊' -ForegroundColor Yellow
    Get-Content $platformErr -Tail 20 -ErrorAction SilentlyContinue
    Stop-Process -Id $router.Id -ErrorAction SilentlyContinue
    break
  }
}
