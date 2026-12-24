param([string]$Nupkg)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$tmp = Join-Path $env:TEMP ("reflux-nupkg-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

$z = [IO.Compression.ZipFile]::OpenRead($Nupkg)
$e = $z.GetEntry('lib/app/resources/app.asar')
if (-not $e) { $z.Dispose(); exit 0 }  # delta package or different layout — skip
[IO.Compression.ZipFileExtensions]::ExtractToFile($e, "$tmp\app.asar", $true)
$z.Dispose()

$env:FLUXER_ASAR = "$tmp\app.asar"
node "$PSScriptRoot\cli\index.js" | Out-Null

# Retry if Update.exe holds the zip while applying.
for ($i = 0; $i -lt 30; $i++) {
	try {
		$z = [IO.Compression.ZipFile]::Open($Nupkg, 'Update')
		break
	} catch { Start-Sleep -Seconds 2 }
}
if (-not $z) { exit 1 }
$e = $z.GetEntry('lib/app/resources/app.asar'); $e.Delete()
$ne = $z.CreateEntry('lib/app/resources/app.asar', [IO.Compression.CompressionLevel]::Optimal)
$ws = $ne.Open(); $rs = [IO.File]::OpenRead("$tmp\app.asar"); $rs.CopyTo($ws); $ws.Close(); $rs.Close()
$z.Dispose()
cmd /c "rd /s /q `"$tmp`""