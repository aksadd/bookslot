param([string]$Milestone = 'production-work')
$ErrorActionPreference = 'Stop'
$workspacePath = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$checkpointPath = Join-Path $env:TEMP ('bookslot-checkpoint-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $checkpointPath | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$archivePath = Join-Path $checkpointPath 'source.zip'
$archive = [IO.Compression.ZipFile]::Open($archivePath, [IO.Compression.ZipArchiveMode]::Create)
$files = @()
foreach ($directory in @('src','public','test','tools','database','docs')) {
    $target = Join-Path $workspacePath $directory
    if (Test-Path -LiteralPath $target) { $files += Get-ChildItem -LiteralPath $target -File -Recurse }
}
$files += Get-ChildItem -LiteralPath $workspacePath -File
$count = 0
try {
    foreach ($file in $files) {
        if ($file.Name -like '.env*' -or $file.Name -like '*.local' -or $file.Extension -in @('.key','.pem')) { continue }
        $resolved = $file.FullName
        if (!$resolved.StartsWith($workspacePath + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Checkpoint path left workspace' }
        $relative = $resolved.Substring($workspacePath.Length + 1).Replace('\','/')
        if ($relative -match '(^|/)(node_modules|\.git|\.output|\.tanstack|\.nitro|\.wrangler)(/|$)') { continue }
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$resolved,$relative,[IO.Compression.CompressionLevel]::Optimal) | Out-Null
        $count++
    }
} finally { $archive.Dispose() }
@{milestone=$Milestone;createdAt=(Get-Date).ToUniversalTime().ToString('o');path=$archivePath;sha256=(Get-FileHash -Algorithm SHA256 -LiteralPath $archivePath).Hash;files=$count;exclusions='Environment files, credentials, dependencies and build artifacts; not a DB backup'} | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $workspacePath 'docs/evidence/latest-checkpoint.json')
Write-Output ('Created recoverable source checkpoint with ' + $count + ' files; credentials excluded.')
