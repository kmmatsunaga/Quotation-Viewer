# Deploy Cavka to Cloud Run (2026-11-13, migration from Vercel Hobby after the fair-use pause)
#
#   .\scripts\deploy-cloudrun.ps1 -EnvFile <path to env.cloudrun.yaml>
#
# Prereqs: gcloud auth (user or service account), project booking-data-388605.
# EnvFile = production env as YAML (contains secrets, keep it outside the repo).
# For code-only redeploys omit -EnvFile (existing env vars are kept).
# NOTE: keep this file ASCII only. Windows PowerShell 5.1 reads scripts without BOM as ANSI
#       and Japanese comments break parsing.

param(
  [string]$EnvFile = "",
  [string]$Project = "booking-data-388605",
  [string]$Region = "asia-northeast1",
  [string]$Service = "cavka"
)
# gcloud writes progress to stderr; with "Stop" PowerShell 5.1 turns that into a terminating error.
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

if (-not (Test-Path ".env.production")) { throw ".env.production (NEXT_PUBLIC_* only) is missing. Generate it with scratchpad/make_env_yaml.py" }

Write-Host "== enable APIs"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com cloudscheduler.googleapis.com --project $Project 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { throw "services enable failed" }

$deployArgs = @(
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
if ($EnvFile -ne "") { $deployArgs += @("--env-vars-file", $EnvFile) }

Write-Host "== deploy (Cloud Build builds the image; takes a few minutes)"
& gcloud @deployArgs
if ($LASTEXITCODE -ne 0) { throw "gcloud run deploy failed" }

$url = (gcloud run services describe $Service --project $Project --region $Region --format "value(status.url)" 2>$null).Trim()
Write-Host "== URL: $url"

# Origin for internal fetches (getCronOrigin)
gcloud run services update $Service --project $Project --region $Region --update-env-vars "CRON_ORIGIN=$url" --quiet 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { throw "CRON_ORIGIN update failed" }
Write-Host "== CRON_ORIGIN set"

$health = Invoke-RestMethod "$url/api/ops/runtime"
Write-Host ("== runtime: node={0} patched={1}" -f $health.node, $health.patchedForOct2026)
