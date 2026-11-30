# One-command install of the SNMP Browser helper on Windows. In PowerShell:
#
#   irm https://github.com/ericwb/snmp-browser/releases/download/v<ver>/get-helper.ps1 | iex
#
# It downloads the helper bundle from the same release, checks its SHA-256,
# unpacks it into %LOCALAPPDATA%\SNMP Browser, makes sure a supported Python
# (3.11+) is available, and runs the bundle's install.ps1, which registers the
# helper with Firefox, Chrome, Edge and other Chromium-based browsers.
# No admin rights needed.
#
# If no Python 3.11+ is installed, it fetches a private one with uv (a pinned
# release, checked against its SHA-256) into the same folder.
#
# To uninstall:  $env:SNMP_BROWSER_UNINSTALL = "1"; irm <same URL> | iex
#
# Environment (mainly for testing):
#   SNMP_BROWSER_DOWNLOAD        base URL to fetch the helper bundle from
#   SNMP_BROWSER_PRIVATE_PYTHON  1 = always use a private Python
#   SNMP_BROWSER_HOME            install folder
#
# This runs inside the caller's PowerShell session (irm | iex), so it never
# calls `exit`, which would close their window; errors are thrown instead.

& {
  $ErrorActionPreference = "Stop"
  $ProgressPreference = "SilentlyContinue"  # Invoke-WebRequest is very slow with progress bars on PS 5.1
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  # Stamped by scripts/package.sh; "latest" means the newest release.
  $Version = "@VERSION@"
  $Repo = "ericwb/snmp-browser"
  $UvVersion = "0.13.7"
  $PythonVersion = "3.13"

  $Dest = if ($env:SNMP_BROWSER_HOME) { $env:SNMP_BROWSER_HOME } else { Join-Path $env:LOCALAPPDATA "SNMP Browser" }

  function Invoke-Installer([string[]]$Arguments) {
    # install.ps1 runs as its own process: the default execution policy
    # blocks running .ps1 files in this session.
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Dest "helper\install.ps1") @Arguments
    if ($LASTEXITCODE -ne 0) { throw "The helper installer failed (exit code $LASTEXITCODE)." }
  }

  if ($env:SNMP_BROWSER_UNINSTALL -eq "1") {
    if (Test-Path (Join-Path $Dest "helper\install.ps1")) { Invoke-Installer @("-Uninstall") }
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $Dest
    Write-Host "Removed the SNMP Browser helper from $Dest."
    return
  }

  function Get-File([string]$Url, [string]$Path) {
    try { Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Path }
    catch { throw "Couldn't download ${Url}: $($_.Exception.Message)" }
  }
  function Get-Sha256([string]$Path) { (Get-FileHash -Algorithm SHA256 $Path).Hash.ToLowerInvariant() }

  if ($Version.StartsWith("@") -or $Version -eq "latest") {
    # Not stamped (run from a source checkout): use the newest release.
    $latest = Invoke-RestMethod -UseBasicParsing "https://api.github.com/repos/$Repo/releases/latest"
    $Version = $latest.tag_name.TrimStart("v")
  }
  $Base = if ($env:SNMP_BROWSER_DOWNLOAD) { $env:SNMP_BROWSER_DOWNLOAD } else { "https://github.com/$Repo/releases/download/v$Version" }
  $Name = "snmp-browser-helper-$Version"

  $Tmp = Join-Path ([IO.Path]::GetTempPath()) ("snmp-browser-" + [Guid]::NewGuid())
  New-Item -ItemType Directory -Path $Tmp | Out-Null
  try {
    # --- helper bundle ----------------------------------------------------------
    Write-Host "Downloading the SNMP Browser helper $Version..."
    $zip = Join-Path $Tmp "$Name.zip"
    Get-File "$Base/$Name.zip" $zip
    Get-File "$Base/$Name.zip.sha256" "$zip.sha256"
    $want = ((Get-Content -Raw "$zip.sha256").Trim() -split "\s+")[0].ToLowerInvariant()
    if ((Get-Sha256 $zip) -ne $want) { throw "Checksum mismatch for $Name.zip; not installing." }
    Expand-Archive -Path $zip -DestinationPath $Tmp

    New-Item -ItemType Directory -Force -Path $Dest | Out-Null
    $helper = Join-Path $Dest "helper"
    if (Test-Path $helper) {
      try { Remove-Item -Recurse -Force $helper }
      catch { throw "Couldn't replace $helper. Close all SNMP Browser tabs (they keep the helper running) and try again." }
    }
    Move-Item (Join-Path $Tmp $Name) $helper

    # --- Python -----------------------------------------------------------------
    $python = $null
    if ($env:SNMP_BROWSER_PRIVATE_PYTHON -ne "1") {
      $check = "import sys; sys.exit(not (sys.version_info[0] == 3 and sys.version_info[1] >= 11))"
      $candidates = @()
      if (Get-Command py -ErrorAction SilentlyContinue) { $candidates += ,@("py", "-3") }
      if (Get-Command python -ErrorAction SilentlyContinue) { $candidates += ,@("python") }
      foreach ($c in $candidates) {
        $extra = @($c | Select-Object -Skip 1)
        & $c[0] @extra -c $check 2>$null
        if ($LASTEXITCODE -eq 0) {
          $python = (& $c[0] @extra -c "import sys; print(sys.executable)").Trim()
          break
        }
      }
    }

    if (-not $python) {
      $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "aarch64" } else { "x86_64" }
      $uvSha = @{
        "x86_64"  = "0cdc5b38fe5a8168ed6a25814f5ba43c21d313dd3187314fccb37b7cec46e021"
        "aarch64" = "505d9e65e7692bac3ddf98c66754aa26c5050c409c184af30a881a0a72cc85e3"
      }[$arch]
      Write-Host "No Python 3.11+ found; installing a private Python $PythonVersion into $Dest..."
      $uvZip = Join-Path $Tmp "uv.zip"
      Get-File "https://github.com/astral-sh/uv/releases/download/$UvVersion/uv-$arch-pc-windows-msvc.zip" $uvZip
      if ((Get-Sha256 $uvZip) -ne $uvSha) { throw "Checksum mismatch for uv $UvVersion; not installing." }
      $uvDir = Join-Path $Dest "uv"
      New-Item -ItemType Directory -Force -Path $uvDir | Out-Null
      Expand-Archive -Force -Path $uvZip -DestinationPath $uvDir
      $uv = Join-Path $uvDir "uv.exe"
      $env:UV_PYTHON_INSTALL_DIR = Join-Path $Dest "python"
      $env:UV_NO_CONFIG = "1"
      & $uv python install --quiet $PythonVersion
      if ($LASTEXITCODE -ne 0) { throw "Installing a private Python failed." }
      $python = (& $uv python find --managed-python $PythonVersion).Trim()
      if ($LASTEXITCODE -ne 0 -or -not $python) { throw "Couldn't find the private Python." }
    }

    # --- install & register -------------------------------------------------------
    Invoke-Installer @("-Python", $python, "-Quiet")
    Write-Host ""
    Write-Host "The SNMP Browser helper $Version is installed. Go back to SNMP Browser: it notices by itself."
  }
  finally {
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $Tmp
  }
}
