# Сборка собственного установщика SoundWave.
#
#   pwsh -NoProfile -File installer/build.ps1
#   pwsh -NoProfile -File installer/build.ps1 -SkipAppBuild   # только установщик
#
# 1. Собирает приложение (Tauri, без штатных бандлов).
# 2. Собирает маленький деинсталлятор.
# 3. Кладёт оба exe в installer/payload и собирает установщик —
#    отдельное приложение со своим окном и своим кодом установки.
param(
    [string]$Version,
    [switch]$SkipAppBuild
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$installerDir = Join-Path $root 'installer'
$releaseDir = Join-Path $root 'release'
$payloadDir = Join-Path $installerDir 'payload'
$cargo = 'cargo'

if (-not $Version) {
    $conf = Get-Content (Join-Path $root 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
    $Version = $conf.version
}

function Invoke-Step([string]$Title, [scriptblock]$Body) {
    Write-Host "== $Title"
    & $Body
    if ($LASTEXITCODE -ne 0) {
        throw "Шаг «$Title» завершился с кодом $LASTEXITCODE"
    }
}

if (-not $SkipAppBuild) {
    Push-Location $root
    try {
        Invoke-Step 'Сборка приложения' {
            $env:SOUNDWAVE_TAURI = '1'
            & npx tauri build --no-bundle
        }
    } finally {
        Pop-Location
    }
}

$appExe = Join-Path $root 'src-tauri\target\release\soundwave.exe'
if (-not (Test-Path $appExe)) {
    throw "Не найден soundwave.exe: $appExe"
}

Push-Location $installerDir
try {
    Invoke-Step 'Сборка деинсталлятора' {
        & $cargo build --release --manifest-path (Join-Path $installerDir 'uninstaller\Cargo.toml')
    }

    $uninstExe = Join-Path $installerDir 'uninstaller\target\release\soundwave-uninstall.exe'
    if (-not (Test-Path $uninstExe)) {
        throw "Не найден деинсталлятор: $uninstExe"
    }

    New-Item -ItemType Directory -Path $payloadDir -Force | Out-Null
    Copy-Item $appExe (Join-Path $payloadDir 'soundwave.exe') -Force
    Copy-Item $uninstExe (Join-Path $payloadDir 'uninstall.exe') -Force

    $env:SOUNDWAVE_APP_VERSION = $Version
    Invoke-Step 'Сборка установщика' {
        & $cargo build --release --manifest-path (Join-Path $installerDir 'app\src-tauri\Cargo.toml')
    }
} finally {
    Pop-Location
}

$setupExe = Join-Path $installerDir 'app\src-tauri\target\release\soundwave-setup.exe'
if (-not (Test-Path $setupExe)) {
    throw "Не найден установщик: $setupExe"
}

New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null
$outFile = Join-Path $releaseDir "SoundWave-Setup-$Version.exe"
Copy-Item $setupExe $outFile -Force

$file = Get-Item $outFile
Write-Host ("Готово: {0} ({1:N1} МБ)" -f $file.FullName, ($file.Length / 1MB))
