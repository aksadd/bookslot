param([string]$EvidenceDirectory = '')
$ErrorActionPreference = 'Continue'
# Fresh Node process per server fixture. Library rate-limit caches and mocked clocks must not leak between applications.
# Direct PowerShell launching is required on this Windows host because Node child-process spawning is denied.
if (-not $EvidenceDirectory) { $EvidenceDirectory = Join-Path (Get-Location) ('docs/evidence/database-' + (Get-Date -Format 'yyyyMMdd-HHmmss')) }
$caseDirectory = Join-Path $EvidenceDirectory 'database-cases'
New-Item -ItemType Directory -Force -Path $caseDirectory | Out-Null
$files = @(
    'test/postgres.integration.mjs',
    'test/postgres-rls.integration.mjs',
    'test/appointment-commands.integration.mjs',
    'test/resource-commands.integration.mjs',
    'test/customer-model.integration.mjs',
    'test/customer-management.integration.mjs',
    'test/auth-workflows.integration.mjs',
    'test/auth-two-factor.integration.mjs',
    'test/session-policy.integration.mjs',
    'test/account-lifecycle.integration.mjs',
    'test/account-data.integration.mjs',
    'test/account-preferences.integration.mjs',
    'test/account-audit.integration.mjs',
    'test/tenant-audit.integration.mjs',
    'test/publication-commands.integration.mjs',
    'test/workspace-creation.integration.mjs',
    'test/workspace-onboarding.integration.mjs',
    'test/workspace-invitations.integration.mjs',
    'test/workspace-security.integration.mjs',
    'test/workspace-members.integration.mjs',
    'test/platform-admin-security.integration.mjs',
    'test/support-tickets.integration.mjs',
    'test/workspace-waitlist.integration.mjs',
    'test/slot-rescue.integration.mjs',
    'test/slot-rescue-worker.integration.mjs',
    'test/reconfirmation-worker.integration.mjs',
    'test/outbox-worker.integration.mjs',
    'test/auth-mail.integration.mjs'
)
$results = @()
$totals = @{ tests = 0; passed = 0; failed = 0; skipped = 0 }
foreach ($file in $files) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $lines = & node --env-file=.env.test.local --test --test-isolation=none --test-reporter=tap $file 2>&1
    $code = $LASTEXITCODE
    $timer.Stop()
    $output = ($lines | ForEach-Object { $_.ToString() }) -join [Environment]::NewLine
    $name = [IO.Path]::GetFileNameWithoutExtension($file)
    $output | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $caseDirectory ($name + '.txt'))
    $counts = @{}
    foreach ($pair in @(@('tests', 'tests'), @('passed', 'pass'), @('failed', 'fail'), @('skipped', 'skipped'))) {
        $match = [regex]::Match($output, ('(?m)^# ' + $pair[1] + '\s+([0-9]+)\s*$'))
        $counts[$pair[0]] = if ($match.Success) { [int]$match.Groups[1].Value } else { 0 }
        $totals[$pair[0]] += $counts[$pair[0]]
    }
    $status = if ($code -ne 0 -or $counts.tests -eq 0 -or $counts.failed -gt 0 -or $counts.skipped -gt 0) { 'FAIL' } else { 'PASS' }
    $results += @{ file = $file; status = $status; exitCode = $code; durationMs = $timer.ElapsedMilliseconds; counts = $counts; log = ('database-cases/' + $name + '.txt') }
    Write-Output ($file + ': ' + $status + ' (' + $counts.tests + ' tests; ' + $counts.skipped + ' skipped)')
}
$summary = @{ event = 'test.database.suite'; isolation = 'Fresh server process per file; concurrent database client tests retained'; totals = $totals; cases = $results }
$summary | ConvertTo-Json -Depth 7 | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $EvidenceDirectory 'database-summary.json')
Write-Output ($summary | ConvertTo-Json -Depth 7 -Compress)
if (@($results | Where-Object { $_.status -ne 'PASS' }).Count -gt 0) { exit 1 }
exit 0
