# Cavka を Cloud Run にデプロイする (2026-11-13、Vercel Hobby 停止に伴う移行)
#
#   .\scripts\deploy-cloudrun.ps1 -EnvFile <env.cloudrun.yaml のパス>
#
# 前提: gcloud auth login 済み、プロジェクト booking-data-388605。
# EnvFile は Vercel の本番 env を YAML にしたもの (秘密を含むのでリポジトリ外に置く)。
# 2 回目以降 (コードの更新だけ) は -EnvFile を省略してよい (環境変数は前回のまま残る)。

param(
  [string]$EnvFile = "",
  [string]$Project = "booking-data-388605",
  [string]$Region = "asia-northeast1",
  [string]$Service = "cavka"
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

if (-not (Test-Path ".env.production")) { throw ".env.production (NEXT_PUBLIC_* のみ) がありません。scratchpad の make_env_yaml.py で生成してください" }

Write-Host "== API 有効化"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com cloudscheduler.googleapis.com --project $Project | Out-Null

$args = @(
  "run", "deploy", $Service,
  "--source", ".",
  "--project", $Project, "--region", $Region,
  "--platform", "managed",
  "--allow-unauthenticated",
  "--memory", "1Gi", "--cpu", "1",
  "--timeout", "1800",
  "--concurrency", "20",
  "--min-instances", "0", "--max-instances", "3",
  "--cpu-boost",
  "--quiet"
)
if ($EnvFile -ne "") { $args += @("--env-vars-file", $EnvFile) }

Write-Host "== デプロイ (Cloud Build でイメージ作成、数分)"
& gcloud @args
if ($LASTEXITCODE -ne 0) { throw "gcloud run deploy failed" }

$url = (gcloud run services describe $Service --project $Project --region $Region --format "value(status.url)").Trim()
Write-Host "== URL: $url"

# 内部 fetch の起点 (getCronOrigin) を自分の URL にする
gcloud run services update $Service --project $Project --region $Region --update-env-vars "CRON_ORIGIN=$url" --quiet | Out-Null
Write-Host "== CRON_ORIGIN を設定"

$health = Invoke-RestMethod "$url/api/ops/runtime"
Write-Host ("== runtime: node={0} patched={1}" -f $health.node, $health.patchedForOct2026)
