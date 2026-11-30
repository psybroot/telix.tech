# Install Telix on Windows and set this PC up as an always-on node.
#
#   irm https://telix.tech/install.ps1 | iex
#
# To pair it in the same step, pass the link from My devices -> + Add a device:
#   & ([scriptblock]::Create((irm https://telix.tech/install.ps1))) -Join "<link>"
#
# Installs into %LOCALAPPDATA%\Telix (no admin needed), adds "telix" to your PATH,
# and starts the node at every login. $env:TELIX_DL overrides the download location.
param(
  [string]$Join,
  [string]$Name,
  [string]$DropDir,
  [switch]$AiContacts
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # makes Invoke-WebRequest much faster
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$dl = if ($env:TELIX_DL) { $env:TELIX_DL.TrimEnd('/') } else { 'https://dl.telix.tech' }

# ---- which download fits this PC (a 32-bit PowerShell on 64-bit Windows reports the real CPU here)
$cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$target = switch ($cpu) {
  'AMD64' { 'win32-x64' }
  'ARM64' { 'win32-arm64' }
  default { throw "Telix needs 64-bit Windows (this PC reports $cpu)." }
}
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path $tar)) { throw 'This needs Windows 10 (1803) or newer, which includes tar.exe.' }

# ---- find the latest version for it
$manifest = Invoke-RestMethod "$dl/latest.json"
$entry = $manifest.targets.$target
if (-not $entry) { throw "No download for $target in $dl/latest.json" }
$version = $manifest.version
Write-Host "Installing telix $version for $target..."

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("telix-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $archive = Join-Path $tmp $entry.file
  Invoke-WebRequest "$dl/$($entry.file)" -OutFile $archive -UseBasicParsing
  $got = (Get-FileHash $archive -Algorithm SHA256).Hash.ToLower()
  if ($got -ne $entry.sha256) { throw "Checksum mismatch for $($entry.file); not installing." }

  # ---- unpack into its own version folder, then let it install itself
  $dest = Join-Path $env:LOCALAPPDATA "Telix\app\versions\$version"
  if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
  New-Item -ItemType Directory -Path $dest -Force | Out-Null
  & $tar -xzf $archive -C $dest --strip-components=1
  if ($LASTEXITCODE -ne 0) { throw 'Unpacking failed.' }
} finally {
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

$opts = @('node', 'install')
if ($Join) { $opts += @('--join', $Join) }
if ($Name) { $opts += @('--name', $Name) }
if ($DropDir) { $opts += @('--drop-dir', $DropDir) }
if ($AiContacts) { $opts += '--ai-contacts' }
& (Join-Path $dest 'bin\node.exe') (Join-Path $dest 'telix.mjs') @opts
