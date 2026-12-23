$ErrorActionPreference = 'Continue'
$evidenceDirectory = Join-Path (Get-Location) ('docs/evidence/run-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Force -Path $evidenceDirectory | Out-Null
$checks = @(
    @{ Name = 'typecheck'; Arguments = @('node_modules/typescript/bin/tsc', '--noEmit') },
    @{ Name = 'lint'; Arguments = @('node_modules/eslint/bin/eslint.js', '.') },
    @{ Name = 'unit'; Arguments = @('node_modules/vitest/vitest.mjs', 'run', '--configLoader', 'native', '--pool', 'threads') },
    @{ Name = 'server'; Arguments = @('--test', '--test-isolation=none', 'test/server-foundations.test.mjs', 'test/auth-workflows.test.mjs', 'test/auth-mail.test.mjs', 'test/account-lifecycle.test.mjs', 'test/account-data.test.mjs', 'test/publication-commands.test.mjs', 'test/outbox-worker.test.mjs', 'test/worker-loop.test.mjs', 'test/session-return.test.mjs') },
    @{ Name = 'security'; Arguments = @('--test', '--test-isolation=none', 'test/security-regression.test.mjs') },
    @{ Name = 'booking-client'; Arguments = @('--conditions=development', '--import', './tools/tsx-test-loader.mjs', '--test', '--test-isolation=none', 'test/public-booking-client.test.mjs', 'test/workspace-client.test.mjs', 'test/account-controls-client.test.mjs', 'test/platform-admin-client.test.mjs', 'test/persistent-waitlist-client.test.mjs') },
    @{ Name = 'database'; Program = 'powershell'; Arguments = @('-ExecutionPolicy', 'Bypass', '-File', 'tools/test-database-suite.ps1', '-EvidenceDirectory', $evidenceDirectory) },
    @{ Name = 'requirements'; Arguments = @('tools/requirements-tracker.mjs') },
    @{ Name = 'build'; Arguments = @('node_modules/vite/bin/vite.js', 'build', '--configLoader', 'native') }
)
$results = @()
$startedAt = (Get-Date).ToUniversalTime().ToString('o')
foreach ($check in $checks) {
    $log = Join-Path $evidenceDirectory ($check.Name + '.txt')
    $checkArguments = $check.Arguments
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $program = if ($check.Program) { $check.Program } else { 'node' }
    & $program @checkArguments *> $log
    $code = $LASTEXITCODE
    $timer.Stop()
    $output = Get-Content -LiteralPath $log -Raw
    $status = if ($code -ne 0) { 'FAIL' } elseif ($output -match '(?:# skipped|skipped) [1-9]|[1-9][0-9]* skipped') { 'INCOMPLETE' } else { 'PASS' }
    $results += @{ name = $check.Name; command = ($program + ' ' + ($checkArguments -join ' ')); exitCode = $code; status = $status; durationMs = $timer.ElapsedMilliseconds; log = ($check.Name + '.txt') }
    Write-Output ($check.Name + ': ' + $status + ' (exit ' + $code + ')')
}
$summary = @{
    startedAt = $startedAt; finishedAt = (Get-Date).ToUniversalTime().ToString('o'); node = (& node --version)
    environment = 'Windows; isolated synthetic PostgreSQL 19 on localhost:55439; serial query workers, concurrent clients'; revision = 'Source export without Git metadata; see source manifest'
    specificationSha256 = (Get-FileHash -Algorithm SHA256 'docs/Bookslot-Production-Implementation-Spec.txt').Hash
    lockfileSha256 = (Get-FileHash -Algorithm SHA256 'bun.lock').Hash
    checks = $results
}
$summary | ConvertTo-Json -Depth 6 | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $evidenceDirectory 'summary.json')
Write-Output ('Evidence: ' + $evidenceDirectory)
if (@($results | Where-Object { $_.status -ne 'PASS' }).Count -gt 0) { exit 1 }
exit 0
