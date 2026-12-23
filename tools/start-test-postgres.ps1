$ErrorActionPreference = 'Stop'
# Resume this project's existing disposable cluster only. Never initializes or changes authentication.
$instanceLine = Get-Content -LiteralPath '.env.postgres-instance.local' | Where-Object { $_ -match '^BOOKSLOT_TEST_CLUSTER=' } | Select-Object -First 1
$connectionLine = Get-Content -LiteralPath '.env.test.local' | Where-Object { $_ -match '^DATABASE_TEST_URL=' } | Select-Object -First 1
if (-not $instanceLine -or -not $connectionLine) { throw 'Existing disposable test configuration is required.' }
$clusterRoot = [IO.Path]::GetFullPath(($instanceLine -split '=', 2)[1].Trim('"'))
$temporaryRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
if (-not $clusterRoot.StartsWith($temporaryRoot, [StringComparison]::OrdinalIgnoreCase) -or
    [IO.Path]::GetFileName($clusterRoot) -notmatch '^bookslot-pg-test-[a-f0-9]{32}$') { throw 'Refusing a cluster outside this project disposable test location.' }
$connection = [Uri](($connectionLine -split '=', 2)[1].Trim('"'))
if ($connection.Host -notin @('127.0.0.1', 'localhost') -or $connection.Port -ne 55439 -or
    $connection.AbsolutePath -notmatch '^/bookslot_disposable_[a-f0-9]+_test$') { throw 'Only the dedicated localhost:55439 test instance is allowed.' }
$clusterData = Join-Path $clusterRoot 'data'
if (-not (Test-Path -LiteralPath (Join-Path $clusterData 'PG_VERSION'))) { throw 'Existing cluster data is unavailable; do not reinitialize it.' }
& 'C:\Program Files\PostgreSQL\19\bin\pg_isready.exe' -h 127.0.0.1 -p 55439 -t 1 *> $null
if ($LASTEXITCODE -in @(0, 1)) { throw 'Dedicated test instance is already running or starting. Refusing a second instance.' }
Write-Output 'Resuming existing disposable PostgreSQL on localhost:55439. Authentication and application client concurrency are unchanged.'
# Windows background-worker signaling is unavailable in this execution host. These are test-only performance settings.
& 'C:\Program Files\PostgreSQL\19\bin\postgres.exe' -D $clusterData -h 127.0.0.1 -p 55439 -c max_worker_processes=0 -c max_parallel_workers=0 -c autovacuum=off -c log_min_error_statement=panic -c log_parameter_max_length_on_error=0
exit $LASTEXITCODE
