# Build standalone Windows x64 portable package with bundled official Node.js and PaperGrader.exe.
# Pure ASCII script for Windows PowerShell 5.1 encoding safety.
# Never accepts "latest" or arbitrary PATH node.exe. Verifies archive SHA-256, layout, PE arch and runtime version.
[CmdletBinding()]
param(
  [string]$NodeArchive = '',
  [string]$NodeVersion = '',
  [string]$ExpectedSha256 = '',
  [string]$OutDir = '',
  [switch]$DownloadIfMissing,
  [switch]$SkipPostVerify,
  [int]$VerifyPort = 4318,
  [string]$VcToolsDir = '',
  [string]$WindowsSdkDir = '',
  [string]$WindowsSdkVersion = '',
  [string]$PrebuiltLauncherExe = ''
)

$ErrorActionPreference = 'Stop'
$scriptDir = $PSScriptRoot
$repoRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $scriptDir))
$utf8NoBom = New-Object System.Text.UTF8Encoding $false

if (-not $NodeArchive) { $NodeArchive = $env:PAPER_GRADER_NODE_ZIP }

$manifestPath = Join-Path $repoRoot 'desktop\windows\runtime-manifest.json'
$runtimeManifest = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json

if (-not $NodeVersion) { $NodeVersion = [string]$runtimeManifest.defaultVersion }
if ($NodeVersion.Trim().ToLowerInvariant() -eq 'latest') {
  throw "Node version 'latest' is forbidden. Use a pinned numeric x.y.z version from runtime-manifest.json."
}
$ver = $NodeVersion.Trim()
if ($ver.StartsWith('v')) { $ver = $ver.Substring(1) }
if ($ver -notmatch '^\d+\.\d+\.\d+$') {
  throw "Node version must be numeric x.y.z (got '$NodeVersion')."
}

$verProp = $runtimeManifest.versions.PSObject.Properties[$ver]
$entry = $null
if ($verProp) { $entry = $verProp.Value }

$manifestSha = ''
$archiveName = "node-v$ver-win-x64.zip"
$officialUrl = ''
if ($entry) {
  $manifestSha = [string]$entry.sha256
  if ($entry.archiveName) { $archiveName = [string]$entry.archiveName }
  if ($entry.downloadUrl) { $officialUrl = [string]$entry.downloadUrl }
}

if ($ExpectedSha256) {
  if ($ExpectedSha256 -notmatch '^[0-9a-fA-F]{64}$') { throw '-ExpectedSha256 must be 64 hex chars' }
  if ($manifestSha -and ($manifestSha.ToLowerInvariant() -ne $ExpectedSha256.ToLowerInvariant())) {
    throw "Provided -ExpectedSha256 conflicts with repo runtime-manifest.json pinned sha256 for v$ver"
  }
  $expectedSha = $ExpectedSha256.ToLowerInvariant()
} else {
  $expectedSha = $manifestSha.ToLowerInvariant()
}
if (-not $expectedSha) {
  throw "No pinned SHA-256 for Node $ver in runtime-manifest.json and -ExpectedSha256 not supplied."
}
if (-not $officialUrl) { $officialUrl = "https://nodejs.org/dist/v$ver/$archiveName" }
if ($officialUrl -notlike 'https://nodejs.org/dist/*') { throw 'Runtime download URL must come from official https://nodejs.org/dist/' }

if (-not $OutDir) { $OutDir = Join-Path $repoRoot 'release' }
$releaseDir = [System.IO.Path]::GetFullPath($OutDir)
if ($releaseDir -eq $repoRoot -or $releaseDir.Length -lt 10) { throw 'Unsafe release output directory' }
New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null
$buildLogPath = Join-Path $releaseDir 'build.log'

function Write-BuildLog([string]$msg) {
  $line = ('[' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '] ' + $msg)
  Write-Host $line
  Add-Content -LiteralPath $buildLogPath -Value $line -Encoding UTF8
}

# Read desktop single version source
$verModulePath = Join-Path $repoRoot 'desktop\lib\version.mjs'
$verModuleText = [System.IO.File]::ReadAllText($verModulePath, [System.Text.Encoding]::UTF8)
$vmMatch = [regex]::Match($verModuleText, 'DESKTOP_VERSION\s*=\s*[\x27\x22]([^\x27\x22]+)[\x27\x22]')
if (-not $vmMatch.Success) { throw 'Cannot read DESKTOP_VERSION from desktop/lib/version.mjs' }
$desktopVersion = $vmMatch.Groups[1].Value
Write-BuildLog "Desktop version=$desktopVersion, Node version target=$ver"

function Remove-DirContentsBottomUp([string]$Dir) {
  foreach ($sub in [System.IO.Directory]::GetDirectories($Dir)) { Remove-DirContentsBottomUp $sub }
  foreach ($file in [System.IO.Directory]::GetFiles($Dir)) {
    for ($i = 0; $i -lt 6; $i++) {
      try {
        [System.IO.File]::SetAttributes($file, [System.IO.FileAttributes]::Normal)
        [System.IO.File]::Delete($file)
        break
      } catch {
        Start-Sleep -Milliseconds 150
      }
    }
  }
  for ($i = 0; $i -lt 6; $i++) {
    try {
      if ([System.IO.Directory]::Exists($Dir)) { [System.IO.Directory]::Delete($Dir, $false) }
      return
    } catch {
      Start-Sleep -Milliseconds 150
    }
  }
}

function Remove-DirectoryTree([string]$TargetDir) {
  if (-not [System.IO.Directory]::Exists($TargetDir)) { return }
  $full = [System.IO.Path]::GetFullPath($TargetDir)
  if ($full.Length -lt 12) { throw "Unsafe directory cleanup target: $full" }

  # Move out of cloud-synced repo folders (e.g. SynologyDrive) before deleting to avoid scanner contention
  $trash = Join-Path $env:TEMP ('pg-build-trash-' + [guid]::NewGuid().ToString('N'))
  $moved = $false
  for ($i = 0; $i -lt 5; $i++) {
    try {
      [System.IO.Directory]::Move($full, $trash)
      $moved = $true
      break
    } catch {
      Start-Sleep -Milliseconds 200
    }
  }
  $workDir = if ($moved) { $trash } else { $full }
  Remove-DirContentsBottomUp $workDir
}

# 1. Locate pre-downloaded archive (never auto-download unless -DownloadIfMissing explicitly set)
$cacheDir = Join-Path $repoRoot 'build\cache'
$cacheZip = Join-Path $cacheDir $archiveName
$archivePath = ''
if ($NodeArchive) {
  if (-not (Test-Path -LiteralPath $NodeArchive)) {
    throw "Specified -NodeArchive does not exist: $NodeArchive (build never silently downloads over a supplied path)"
  }
  $archivePath = [System.IO.Path]::GetFullPath($NodeArchive)
} elseif (Test-Path -LiteralPath $cacheZip) {
  $archivePath = $cacheZip
} elseif ($DownloadIfMissing) {
  New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
  $curlExe = Join-Path $env:SystemRoot 'System32\curl.exe'
  if (-not (Test-Path $curlExe)) { $curlExe = 'curl.exe' }
  Write-BuildLog "Downloading pinned official Node archive via curl: $officialUrl"
  & $curlExe -fSL --retry 2 -o $cacheZip $officialUrl
  if ($LASTEXITCODE -ne 0) { throw "curl download failed with exit code $LASTEXITCODE" }
  $archivePath = $cacheZip
} else {
  throw "Node archive not supplied and not in cache ($cacheZip). Pass -NodeArchive (or set PAPER_GRADER_NODE_ZIP), or use -DownloadIfMissing for official $officialUrl"
}

if ([System.IO.Path]::GetFileName($archivePath) -ne $archiveName) {
  throw "Archive filename must be $archiveName for pinned source verification (got $([System.IO.Path]::GetFileName($archivePath)))"
}

$actualArchiveSha = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
Write-BuildLog "Archive SHA-256 computed: $actualArchiveSha"
if ($actualArchiveSha -ne $expectedSha) {
  throw "Node archive SHA-256 mismatch! Expected $expectedSha, actual $actualArchiveSha"
}
Write-BuildLog "Archive SHA-256 matches pinned official digest."

$tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path $tarExe)) { throw "Windows bsdtar not found at $tarExe" }

# 2. Inspect and extract ONLY node.exe and LICENSE from the official archive
$zipList = & $tarExe -tf $archivePath
$rootPrefix = "node-v$ver-win-x64"
$nodeMember = "$rootPrefix/node.exe"
$licMember = "$rootPrefix/LICENSE"
if ($zipList -notcontains $nodeMember -or $zipList -notcontains $licMember) {
  throw "Official archive must contain exact members $nodeMember and $licMember"
}

$extractTmp = Join-Path $env:TEMP ('pg-node-extract-' + [guid]::NewGuid().ToString('N').Substring(0, 10))
$stagingDir = Join-Path $releaseDir 'desktop-win-x64'
$candidateZip = Join-Path $releaseDir ('.candidate-' + [guid]::NewGuid().ToString('N') + '.zip')
$verifyParent = Join-Path $env:TEMP ('pg-portable-verify-' + [guid]::NewGuid().ToString('N').Substring(0, 10))
$zhDirName = (-join ([char]0x89E3, [char]0x538B)) + ' ' + (-join ([char]0x76EE, [char]0x5F55))
$verifyRoot = Join-Path $verifyParent ($zhDirName + ' with space ' + [guid]::NewGuid().ToString('N').Substring(0, 6))
$verifyResultJson = Join-Path $verifyParent 'verify-result.json'

try {
  New-Item -ItemType Directory -Force -Path $extractTmp | Out-Null
  & $tarExe -xf $archivePath -C $extractTmp $nodeMember $licMember
  if ($LASTEXITCODE -ne 0) { throw "Selective extraction failed with exit code $LASTEXITCODE" }

  $srcNodeExe = Join-Path $extractTmp "$rootPrefix\node.exe"
  $srcLic = Join-Path $extractTmp "$rootPrefix\LICENSE"
  if (-not (Test-Path $srcNodeExe) -or -not (Test-Path $srcLic)) { throw 'Extracted node.exe or LICENSE missing' }

  # PE x64 check on node.exe
  $nb = [System.IO.File]::ReadAllBytes($srcNodeExe)
  $peOff = [BitConverter]::ToUInt32($nb, 0x3c)
  $mach = [BitConverter]::ToUInt16($nb, [int]$peOff + 4)
  $magic = [BitConverter]::ToUInt16($nb, [int]$peOff + 24)
  if ($mach -ne 0x8664 -or $magic -ne 0x20b) { throw 'Extracted node.exe is not x64 PE32+ architecture' }

  # Rebuild staging from scratch (whitelist only)
  if (Test-Path -LiteralPath $stagingDir) {
    if (-not ([System.IO.Path]::GetFullPath($stagingDir)).StartsWith($releaseDir + [System.IO.Path]::DirectorySeparatorChar)) {
      throw 'Staging path safety check failed'
    }
    Remove-DirectoryTree $stagingDir
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $stagingDir 'runtime') | Out-Null
  Copy-Item -LiteralPath $srcNodeExe -Destination (Join-Path $stagingDir 'runtime\node.exe')
  Copy-Item -LiteralPath $srcLic -Destination (Join-Path $stagingDir 'runtime\LICENSE')

  $stagingNode = Join-Path $stagingDir 'runtime\node.exe'
  $rtJson = & $stagingNode -p "JSON.stringify({platform:process.platform,arch:process.arch,version:process.versions.node})"
  if ($LASTEXITCODE -ne 0) { throw 'Bundled runtime\\node.exe failed to execute during verification' }
  $rtInfo = $rtJson | ConvertFrom-Json
  if ($rtInfo.platform -ne 'win32' -or $rtInfo.arch -ne 'x64' -or $rtInfo.version -ne $ver) {
    throw "Bundled runtime mismatch: platform=$($rtInfo.platform), arch=$($rtInfo.arch), version=$($rtInfo.version) (expected win32/x64/$ver)"
  }
  Write-BuildLog "Bundled runtime verified by execution: $($rtInfo.platform)/$($rtInfo.arch) node v$($rtInfo.version)"

  # 3. Whitelist copy (computed using bundled runtime node, never system node on PATH)
  $whitelistJsonPath = Join-Path $extractTmp 'whitelist.json'
  & $stagingNode (Join-Path $scriptDir 'desktop-whitelist.mjs') --out $whitelistJsonPath
  if ($LASTEXITCODE -ne 0) { throw 'Whitelist computation failed' }
  $wl = [System.IO.File]::ReadAllText($whitelistJsonPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json

  foreach ($relRaw in $wl.files) {
    $rel = [string]$relRaw
    $src = Join-Path $repoRoot $rel
    $dst = Join-Path $stagingDir $rel
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
    Copy-Item -LiteralPath $src -Destination $dst -Force
  }

  Copy-Item -LiteralPath (Join-Path $repoRoot 'start-paper-grader.bat') -Destination (Join-Path $stagingDir 'start-paper-grader.bat') -Force
  $zhBatName = (-join ([char]0x542F, [char]0x52A8, [char]0x8BD5, [char]0x5377, [char]0x9605, [char]0x5377, [char]0x52A9, [char]0x624B)) + '.bat'
  Copy-Item -LiteralPath (Join-Path $repoRoot $zhBatName) -Destination (Join-Path $stagingDir $zhBatName) -Force
  Copy-Item -LiteralPath (Join-Path $repoRoot 'desktop\windows\PORTABLE-README.md') -Destination (Join-Path $stagingDir 'README.md') -Force
  Copy-Item -LiteralPath (Join-Path $repoRoot 'desktop\windows\UPGRADE.md') -Destination (Join-Path $stagingDir 'UPGRADE.md') -Force
  Copy-Item -LiteralPath (Join-Path $repoRoot 'LICENSE') -Destination (Join-Path $stagingDir 'LICENSE') -Force

  $minimalPkg = @{ name = 'gemini-paper-grader-desktop'; version = $desktopVersion; private = $true; type = 'module' } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText((Join-Path $stagingDir 'package.json'), $minimalPkg + "`n", $utf8NoBom)

  # 4. Build native launcher into staging root (obj intermediates outside staging),
  #    or explicitly reuse a previously built PE x64 EXE via -PrebuiltLauncherExe when MSVC is absent.
  if ($PrebuiltLauncherExe) {
    if (-not (Test-Path -LiteralPath $PrebuiltLauncherExe)) { throw "PrebuiltLauncherExe not found: $PrebuiltLauncherExe" }
    $exeBytes = [System.IO.File]::ReadAllBytes($PrebuiltLauncherExe)
    if ($exeBytes.Length -lt 1024) { throw 'PrebuiltLauncherExe is too small to be a valid PE executable' }
    $peOffExe = [BitConverter]::ToUInt32($exeBytes, 0x3c)
    $machExe = [BitConverter]::ToUInt16($exeBytes, [int]$peOffExe + 4)
    if ($machExe -ne 0x8664) { throw 'PrebuiltLauncherExe is not PE x64 (0x8664)' }
    $destExe = Join-Path $stagingDir 'PaperGrader.exe'
    Copy-Item -LiteralPath $PrebuiltLauncherExe -Destination $destExe -Force
    $exeHash = (Get-FileHash -LiteralPath $destExe -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-BuildLog "Using explicit PrebuiltLauncherExe (no MSVC compile; C++ launcher unchanged): sha256=$exeHash"
  } else {
    $launcherParams = @{
      OutExe = (Join-Path $stagingDir 'PaperGrader.exe')
      Version = $desktopVersion
      ObjDir = (Join-Path $releaseDir '.obj-launcher')
    }
    if ($VcToolsDir) { $launcherParams.VcToolsDir = $VcToolsDir }
    if ($WindowsSdkDir) { $launcherParams.WindowsSdkDir = $WindowsSdkDir }
    if ($WindowsSdkVersion) { $launcherParams.WindowsSdkVersion = $WindowsSdkVersion }

    & (Join-Path $repoRoot 'desktop\windows\build-launcher.ps1') @launcherParams
    if ($LASTEXITCODE -ne 0 -and -not (Test-Path (Join-Path $stagingDir 'PaperGrader.exe'))) {
      throw 'Launcher build failed'
    }
    Write-BuildLog 'PaperGrader.exe built into staging.'
  }
  if (-not (Test-Path (Join-Path $stagingDir 'PaperGrader.exe'))) { throw 'PaperGrader.exe missing after launcher build' }

  # 5. Manifest + candidate ZIP + audit
  & $stagingNode (Join-Path $scriptDir 'desktop-zip.mjs') write-manifest --staging $stagingDir --version $desktopVersion --node-version $ver --node-sha $expectedSha
  if ($LASTEXITCODE -ne 0) { throw 'release-manifest.json generation failed' }

  & $stagingNode (Join-Path $scriptDir 'desktop-zip.mjs') pack --staging $stagingDir --zip $candidateZip
  if ($LASTEXITCODE -ne 0) { throw 'ZIP packaging failed' }

  $manifestObj = [System.IO.File]::ReadAllText((Join-Path $stagingDir 'release-manifest.json'), [System.Text.Encoding]::UTF8) | ConvertFrom-Json
  $expectedZipEntries = [int]$manifestObj.fileCount + 1
  $auditOut = & $stagingNode (Join-Path $scriptDir 'desktop-zip.mjs') audit --zip $candidateZip --count $expectedZipEntries
  if ($LASTEXITCODE -ne 0) { throw 'ZIP in-memory audit failed' }
  $audit = $auditOut | ConvertFrom-Json
  Write-BuildLog "Candidate ZIP audited: entries=$($audit.entryCount), bytes=$($audit.zipBytes), sha256=$($audit.zipSha256)"

  if (Test-Path -LiteralPath (Join-Path $stagingDir 'desktop\data')) {
    throw 'Staging directory unexpectedly contains desktop/data'
  }

  # 6. Re-extract candidate ZIP to external dir with Chinese + spaces and run offline package verification
  $verifySummary = $null
  if (-not $SkipPostVerify) {
    $repoPrefix = $repoRoot + [System.IO.Path]::DirectorySeparatorChar
    if ([System.IO.Path]::GetFullPath($verifyParent).StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) {
      throw 'Verification directory must be outside repository'
    }
    New-Item -ItemType Directory -Force -Path $verifyRoot | Out-Null

    # Extract via Windows built-in bsdtar (independent reader of our generated ZIP)
    & $tarExe -xf $candidateZip -C $verifyRoot
    if ($LASTEXITCODE -ne 0) { throw 'Windows bsdtar failed to extract candidate ZIP' }

    $verifyNode = Join-Path $verifyRoot 'runtime\node.exe'
    if (-not (Test-Path $verifyNode)) { throw 'Extracted ZIP missing runtime\\node.exe' }

    $oldEnv = @{
      PATH = $env:PATH
      NO_PROXY = $env:NO_PROXY
      NODE_OPTIONS = $env:NODE_OPTIONS
      ELECTRON_RUN_AS_NODE = $env:ELECTRON_RUN_AS_NODE
      LOCALAPPDATA = $env:LOCALAPPDATA
    }
    try {
      # Hide system Node/npm from PATH; keep only Windows system directory
      $env:PATH = (Join-Path $env:SystemRoot 'System32')
      $env:NO_PROXY = '127.0.0.1,localhost'
      $env:NODE_OPTIONS = ''
      $env:ELECTRON_RUN_AS_NODE = ''
      $env:LOCALAPPDATA = (Join-Path $verifyParent 'isolated-localappdata')
      Push-Location $env:TEMP
      $vOut = & $verifyNode (Join-Path $scriptDir 'verify-desktop-package.mjs') --pkg-root $verifyRoot --result $verifyResultJson --port $VerifyPort
      $vCode = $LASTEXITCODE
      $vOut | ForEach-Object { Write-BuildLog ("[verify] " + $_) }
    } finally {
      Pop-Location
      $env:PATH = $oldEnv.PATH
      $env:NO_PROXY = $oldEnv.NO_PROXY
      $env:NODE_OPTIONS = $oldEnv.NODE_OPTIONS
      $env:ELECTRON_RUN_AS_NODE = $oldEnv.ELECTRON_RUN_AS_NODE
      $env:LOCALAPPDATA = $oldEnv.LOCALAPPDATA
    }
    if ($vCode -ne 0 -or -not (Test-Path $verifyResultJson)) {
      throw "Post-extract package verification failed (exit code $vCode). Previous verified ZIP was preserved."
    }
    $verifySummary = [System.IO.File]::ReadAllText($verifyResultJson, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
    if (-not $verifySummary.ok) { throw 'Post-extract verification JSON did not report ok=true' }
    Write-BuildLog "External unpack offline verification passed: $($verifySummary.checksCount) groups, runtime=$($verifySummary.nodeVersion), lib modules=$($verifySummary.libModulesLoaded)."
  } else {
    Write-BuildLog 'WARNING: -SkipPostVerify was specified; external unpack verification skipped.'
  }

  # 7. Atomic publish ONLY after verification passes (previous verified ZIP preserved on failure)
  $finalZip = Join-Path $releaseDir ("PaperGrader-win-x64-$desktopVersion.zip")
  [System.IO.File]::Copy($candidateZip, $finalZip, $true)
  [System.IO.File]::Delete($candidateZip)
  $finalZipSha = (Get-FileHash -LiteralPath $finalZip -Algorithm SHA256).Hash.ToLowerInvariant()
  $finalZipSize = (Get-Item -LiteralPath $finalZip).Length

  # SHA256SUMS.txt for zip + all staging files
  $sumLines = @("$finalZipSha  $(Split-Path -Leaf $finalZip)")
  $allStagingFiles = Get-ChildItem -LiteralPath $stagingDir -File -Recurse | Sort-Object FullName
  foreach ($f in $allStagingFiles) {
    $rel = $f.FullName.Substring($stagingDir.Length + 1).Replace('\', '/')
    $h = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $sumLines += "$h  $rel"
  }
  [System.IO.File]::WriteAllLines((Join-Path $releaseDir 'SHA256SUMS.txt'), $sumLines, $utf8NoBom)

  $buildInfo = [ordered]@{
    builtAt = (Get-Date).ToString('o')
    desktopVersion = $desktopVersion
    nodeVersion = $ver
    nodeArchiveSha256 = $expectedSha
    zipFileName = (Split-Path -Leaf $finalZip)
    zipSha256 = $finalZipSha
    zipBytes = $finalZipSize
    zipEntryCount = $expectedZipEntries
    programFileCount = [int]$manifestObj.fileCount
    stagingDir = $stagingDir
    manifestFile = (Join-Path $releaseDir 'desktop-win-x64\release-manifest.json')
    postVerifySkipped = [bool]$SkipPostVerify
    postVerifyResult = $verifySummary
    launcherBuildMode = $(if ($PrebuiltLauncherExe) { 'prebuilt' } else { 'msvc' })
    toolchainNote = $(if ($PrebuiltLauncherExe) { 'Explicit PrebuiltLauncherExe (not compiled in this run); Windows built-in tar.exe verified extraction' } else { 'MSVC /MT static CRT x64 GUI; Windows built-in tar.exe verified extraction' })
  }
  [System.IO.File]::WriteAllText((Join-Path $releaseDir 'build-info.json'), (($buildInfo | ConvertTo-Json -Depth 8) + "`n"), $utf8NoBom)

  if (-not $SkipPostVerify) {
    $lastVerified = [ordered]@{
      verifiedAt = (Get-Date).ToString('o')
      zipFileName = (Split-Path -Leaf $finalZip)
      zipSha256 = $finalZipSha
      desktopVersion = $desktopVersion
      nodeVersion = $ver
      cleanMachineM11M16Acceptance = 'pending-clean-machine'
    }
    [System.IO.File]::WriteAllText((Join-Path $releaseDir 'last-verified.json'), (($lastVerified | ConvertTo-Json -Depth 5) + "`n"), $utf8NoBom)
  }

  Write-BuildLog "SUCCESS: $finalZip (SHA256=$finalZipSha, entries=$expectedZipEntries, staging files=$($manifestObj.fileCount))"
  Write-Output ("RELEASE_ZIP=" + $finalZip)
  Write-Output ("RELEASE_ZIP_SHA256=" + $finalZipSha)
} finally {
  if ([System.IO.File]::Exists($candidateZip)) { try { [System.IO.File]::Delete($candidateZip) } catch {} }
  foreach ($cleanDir in @($extractTmp, $verifyParent)) {
    if ([System.IO.Directory]::Exists($cleanDir)) {
      try { Remove-DirectoryTree $cleanDir } catch {}
    }
  }
}
