param([switch]$Historical)
$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)
node 05-tests/run-workflow.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($Historical) { node 05-tests/run-historical.mjs; exit $LASTEXITCODE }
exit 0
