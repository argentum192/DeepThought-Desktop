# Build native Win32 x64 GUI launcher PaperGrader.exe with MSVC + Windows SDK (static CRT /MT).
# Pure ASCII script for Windows PowerShell 5.1 encoding safety.
# Compiler is used only at build time. Output EXE needs only Windows + bundled runtime\node.exe to run.
[CmdletBinding()]
param(
  [string]$OutExe = '',
  [string]$Version = '',
  [string]$VcToolsDir = '',
  [string]$WindowsSdkDir = '',
  [string]$WindowsSdkVersion = '',
  [string]$ObjDir = ''
)

$ErrorActionPreference = 'Stop'
$winDir = $PSScriptRoot
$desktopDir = Split-Path -Parent $winDir
$repoRoot = Split-Path -Parent $desktopDir

if (-not $Version) {
  $verFile = Join-Path $desktopDir 'lib\version.mjs'
  $verText = [System.IO.File]::ReadAllText($verFile, [System.Text.Encoding]::UTF8)
  $m = [regex]::Match($verText, 'DESKTOP_VERSION\s*=\s*[\x27\x22]([^\x27\x22]+)[\x27\x22]')
  if (-not $m.Success) { throw 'Cannot parse DESKTOP_VERSION from desktop/lib/version.mjs' }
  $Version = $m.Groups[1].Value
}

if (-not $OutExe) {
  $OutExe = Join-Path $repoRoot "build\launcher\PaperGrader.exe"
}
$outDir = Split-Path -Parent $OutExe
if (-not $outDir) { $outDir = $repoRoot }
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$OutExe = [System.IO.Path]::GetFullPath($OutExe)

function Find-MsvcToolsDir([string]$Explicit) {
  if ($Explicit -and (Test-Path (Join-Path $Explicit 'bin\Hostx64\x64\cl.exe'))) {
    return [System.IO.Path]::GetFullPath($Explicit)
  }
  $envCandidate = $env:PG_VC_TOOLS_DIR
  if ($envCandidate -and (Test-Path (Join-Path $envCandidate 'bin\Hostx64\x64\cl.exe'))) {
    return [System.IO.Path]::GetFullPath($envCandidate)
  }
  $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
  if (Test-Path $vswhere) {
    $inst = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($inst) {
      $msvcRoot = Join-Path $inst 'VC\Tools\MSVC'
      if (Test-Path $msvcRoot) {
        $dirs = Get-ChildItem -LiteralPath $msvcRoot -Directory | Sort-Object { try { [version]$_.Name } catch { [version]'0.0' } } -Descending
        foreach ($d in $dirs) {
          if (Test-Path (Join-Path $d.FullName 'bin\Hostx64\x64\cl.exe')) { return $d.FullName }
        }
      }
    }
  }
  foreach ($base in @("${env:ProgramFiles}\Microsoft Visual Studio", "${env:ProgramFiles(x86)}\Microsoft Visual Studio")) {
    if (-not $base -or -not (Test-Path $base)) { continue }
    $clCandidates = Get-ChildItem -Path $base -Filter cl.exe -Recurse -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match '\\VC\\Tools\\MSVC\\[^\\]+\\bin\\Hostx64\\x64\\cl\.exe$' } |
      Sort-Object FullName -Descending
    if ($clCandidates) {
      return (Split-Path (Split-Path (Split-Path $clCandidates[0].FullName -Parent) -Parent) -Parent)
    }
  }
  throw 'MSVC x64 toolchain (bin\Hostx64\x64\cl.exe) not found. Install VS2022 Build Tools (MSVC v143 + Windows SDK) or pass -VcToolsDir / PG_VC_TOOLS_DIR.'
}

function Resolve-WinSdk([string]$ExplicitDir, [string]$ExplicitVer) {
  $sdkDir = $ExplicitDir
  if (-not $sdkDir) { $sdkDir = $env:PG_WINDOWS_SDK_DIR }
  if ($sdkDir -and (Test-Path (Join-Path $sdkDir 'Include'))) {
    $ver = $ExplicitVer
    if (-not $ver) { $ver = $env:PG_WINDOWS_SDK_VERSION }
    if (-not $ver) {
      $candidates = Get-ChildItem -LiteralPath (Join-Path $sdkDir 'Include') -Directory |
        Where-Object { Test-Path (Join-Path $sdkDir ('Lib\' + $_.Name)) } |
        Sort-Object { try { [version]$_.Name } catch { [version]'0.0' } } -Descending
      if ($candidates) { $ver = $candidates[0].Name }
    }
    if ($ver -and (Test-Path (Join-Path $sdkDir ('Lib\' + $ver + '\um\x64\kernel32.lib')))) {
      return @([System.IO.Path]::GetFullPath($sdkDir), $ver)
    }
  }
  foreach ($base in @("${env:ProgramFiles(x86)}\Windows Kits\10", "${env:ProgramFiles}\Windows Kits\10")) {
    if (-not $base -or -not (Test-Path (Join-Path $base 'Include'))) { continue }
    $candidates = Get-ChildItem -LiteralPath (Join-Path $base 'Include') -Directory |
      Where-Object { Test-Path (Join-Path $base ('Lib\' + $_.Name + '\um\x64\kernel32.lib')) } |
      Sort-Object { try { [version]$_.Name } catch { [version]'0.0' } } -Descending
    if ($candidates) { return @([System.IO.Path]::GetFullPath($base), $candidates[0].Name) }
  }
  throw 'Windows SDK (Include/Lib um\x64) not found. Install Windows 10/11 SDK or pass -WindowsSdkDir / PG_WINDOWS_SDK_DIR.'
}

$vcDir = Find-MsvcToolsDir $VcToolsDir
$sdkInfo = Resolve-WinSdk $WindowsSdkDir $WindowsSdkVersion
$sdkDir = $sdkInfo[0]
$sdkVer = $sdkInfo[1]

$clExe = Join-Path $vcDir 'bin\Hostx64\x64\cl.exe'
$linkExe = Join-Path $vcDir 'bin\Hostx64\x64\link.exe'
$rcExe = Join-Path $sdkDir "bin\$sdkVer\x64\rc.exe"
if (-not (Test-Path $clExe)) { throw "cl.exe not found: $clExe" }

if (-not $ObjDir) {
  $buildObjDir = Join-Path $repoRoot 'build\launcher\obj'
} else {
  $buildObjDir = [System.IO.Path]::GetFullPath($ObjDir)
}
New-Item -ItemType Directory -Force -Path $buildObjDir | Out-Null

# Win32 FILEVERSION is numeric. Keep the complete release candidate version
# in the display strings and launcher handshake, and mark the PE as prerelease.
$matchVersion = [regex]::Match($Version, '^([0-9]+)\.([0-9]+)\.([0-9]+)(-rc\.[1-9][0-9]*)?$')
if (-not $matchVersion.Success) { throw "Expected x.y.z or x.y.z-rc.N, got '$Version'." }
$v0 = [uint16]$matchVersion.Groups[1].Value
$v1 = [uint16]$matchVersion.Groups[2].Value
$v2 = [uint16]$matchVersion.Groups[3].Value
$isCandidate = $matchVersion.Groups[4].Success
$displayVersion = if ($isCandidate) { $Version } else { "$Version.0" }
$fileFlags = if ($isCandidate) { 'VS_FF_PRERELEASE' } else { '0x0L' }

$rcPath = Join-Path $buildObjDir 'version.rc'
$resPath = Join-Path $buildObjDir 'version.res'
$iconPath = (Join-Path $winDir 'deep-thought.ico').Replace('\', '/')
if (-not (Test-Path -LiteralPath $iconPath)) { throw "Launcher icon not found: $iconPath" }
$rcContent = @"
#include <winver.h>
1 ICON "$iconPath"
1 VERSIONINFO
FILEVERSION $v0,$v1,$v2,0
PRODUCTVERSION $v0,$v1,$v2,0
FILEFLAGSMASK 0x3fL
FILEFLAGS $fileFlags
FILEOS 0x40004L
FILETYPE 0x1L
FILESUBTYPE 0x0L
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "080404b0"
    BEGIN
      VALUE "CompanyName", "Deep Thought"
      VALUE "FileDescription", "Deep Thought Desktop"
      VALUE "FileVersion", "$displayVersion"
      VALUE "InternalName", "PaperGrader"
      VALUE "OriginalFilename", "PaperGrader.exe"
      VALUE "ProductName", "Deep Thought Desktop"
      VALUE "ProductVersion", "$displayVersion"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0804, 1200
  END
END
"@
Set-Content -LiteralPath $rcPath -Value $rcContent -Encoding Unicode

$srcCpp = Join-Path $winDir 'paper_grader_launcher.cpp'
$objCpp = Join-Path $buildObjDir 'paper_grader_launcher.obj'
$rspPath = Join-Path $buildObjDir 'compile.rsp'

$incPaths = @(
  (Join-Path $vcDir 'include'),
  (Join-Path $sdkDir "Include\$sdkVer\ucrt"),
  (Join-Path $sdkDir "Include\$sdkVer\shared"),
  (Join-Path $sdkDir "Include\$sdkVer\um"),
  (Join-Path $sdkDir "Include\$sdkVer\winrt")
)
$libPaths = @(
  (Join-Path $vcDir 'lib\x64'),
  (Join-Path $sdkDir "Lib\$sdkVer\ucrt\x64"),
  (Join-Path $sdkDir "Lib\$sdkVer\um\x64")
)

$oldInclude = $env:INCLUDE
$oldLib = $env:LIB
$oldPath = $env:PATH
try {
  $env:INCLUDE = ($incPaths -join ';')
  $env:LIB = ($libPaths -join ';')
  $env:PATH = (Join-Path $vcDir 'bin\Hostx64\x64') + ';' + (Join-Path $sdkDir "bin\$sdkVer\x64") + ';' + $env:PATH

  if (Test-Path $rcExe) {
    & $rcExe /nologo "/fo$resPath" $rcPath
    if ($LASTEXITCODE -ne 0) { throw "rc.exe failed with exit code $LASTEXITCODE" }
  } else {
    Write-Warning "rc.exe not found; skipping EXE version resource embedding (macro version is still $Version)"
    $resPath = ''
  }

  # Response files in UTF-16LE with BOM so cl/link parse non-ASCII paths regardless of console codepage.
  $verHeader = Join-Path $buildObjDir 'pg_build_version.h'
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[System.IO.File]::WriteAllText($verHeader, ("#pragma once`r`n#define PG_DESKTOP_VERSION `"" + $Version + "`"`r`n"), $utf8NoBom)

  $rspLines = @(
    '/nologo',
    '/c',
    '/utf-8',
    '/std:c++17',
    '/EHsc',
    '/MT',
    '/O2',
    '/W3',
    '/D_CRT_SECURE_NO_WARNINGS',
    ('/FI"' + $verHeader + '"'),
    ('"' + $srcCpp + '"'),
    ('/Fo"' + $objCpp + '"')
  )
  [System.IO.File]::WriteAllText($rspPath, (($rspLines -join "`r`n") + "`r`n"), [System.Text.Encoding]::Unicode)

  $clOut = & $clExe ("@" + $rspPath)
  $clCode = $LASTEXITCODE
  if ($clOut) { $clOut | ForEach-Object { Write-Host $_ } }
  if ($clCode -ne 0 -or -not (Test-Path $objCpp)) {
    throw "MSVC compile failed (exit code $clCode)"
  }

  $linkRsp = Join-Path $buildObjDir 'link.rsp'
  $linkLines = @(
    '/nologo',
    '/SUBSYSTEM:WINDOWS',
    '/MACHINE:X64',
    '/INCREMENTAL:NO',
    ('/OUT:"' + $OutExe + '"')
  )
  $linkLines += ('"' + $objCpp + '"')
  if ($resPath) { $linkLines += ('"' + $resPath + '"') }
  [System.IO.File]::WriteAllText($linkRsp, (($linkLines -join "`r`n") + "`r`n"), [System.Text.Encoding]::Unicode)

  $linkOut = & $linkExe ("@" + $linkRsp)
  $linkCode = $LASTEXITCODE
  if ($linkOut) { $linkOut | ForEach-Object { Write-Host $_ } }
  if ($linkCode -ne 0 -or -not (Test-Path $OutExe)) {
    throw "MSVC link failed (exit code $linkCode)"
  }
} finally {
  $env:INCLUDE = $oldInclude
  $env:LIB = $oldLib
  $env:PATH = $oldPath
}

$hash = (Get-FileHash -LiteralPath $OutExe -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Output ("BUILT_EXE=" + $OutExe)
Write-Output ("VERSION=" + $Version)
Write-Output ("SHA256=" + $hash)
