#requires -Version 5.1
<#
  Regression test for Update-Consent, the function that rewrites
  agy.onboarding.lastLoginUsername in Antigravity's app_storage.json.

  It loads only that function out of switch.ps1 (never the main block, so no
  credential is written and no app is started) and runs it against temporary
  copies of the file.

  powershell -NoProfile -ExecutionPolicy Bypass -File test\consent.ps1
#>
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $PSCommandPath
$scriptPath = Join-Path (Split-Path -Parent $here) 'server\switch.ps1'

$parseErrors = $null
$tokens = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) {
  Write-Host "FAIL  switch.ps1 does not parse"
  $parseErrors | ForEach-Object { Write-Host "      line $($_.Extent.StartLineNumber): $($_.Message)" }
  exit 1
}

$definitions = $ast.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst]
  }, $true)

$wanted = @('Update-Consent')
foreach ($name in $wanted) {
  $definition = $definitions | Where-Object { $_.Name -eq $name } | Select-Object -First 1
  if (-not $definition) {
    Write-Host "FAIL  $name not found in switch.ps1"
    exit 1
  }
  Invoke-Expression $definition.Extent.Text
}

$failures = 0
$checks = 0

function Check {
  param([bool]$Condition, [string]$What)
  $script:checks += 1
  if ($Condition) { return }
  $script:failures += 1
  Write-Host "  FAIL  $What"
}

$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ("agswitch-consent-" + [guid]::NewGuid().ToString('n').Substring(0, 8))
$null = New-Item -ItemType Directory -Path $tempRoot -Force

try {
  $storage = Join-Path $tempRoot 'app_storage.json'
  # Antigravity's file is a flat map of UI keys, one of them the consent line.
  $original = '{"sidebarWidth":320,"agy.onboarding.lastLoginUsername":"old@example.com","agy.onboarding.lastLoginIsGcpTos":false,"jetski.fontSize":13,"nested":{"list":[1,2,3],"text":"keep \"this\""}}'
  [IO.File]::WriteAllText($storage, $original, (New-Object Text.UTF8Encoding($false)))
  $script:AppStorage = $storage

  Write-Host '- rewrites only the consent value'
  $before = Update-Consent -TargetEmail 'new@example.com'
  Check ($before -eq $original) 'returns the previous text for rollback'
  $after = [IO.File]::ReadAllText($storage)
  $document = $after | ConvertFrom-Json
  Check ($document.'agy.onboarding.lastLoginUsername' -eq 'new@example.com') 'consent updated'
  Check ($document.sidebarWidth -eq 320) 'unrelated number untouched'
  Check ($document.'jetski.fontSize' -eq 13) 'unrelated key untouched'
  Check ($document.nested.text -eq 'keep "this"') 'nested text untouched'
  Check ($after.StartsWith('{"sidebarWidth":320,')) 'key order and formatting preserved'
  Check ($after -match '"agy\.onboarding\.lastLoginIsGcpTos":false') 'neighbouring key untouched'

  Write-Host '- same email is a no-op'
  $script:AppStorage = $storage
  $again = Update-Consent -TargetEmail 'new@example.com'
  Check ($null -eq $again) 'no rewrite when nothing changes'
  Check (([IO.File]::ReadAllText($storage)) -eq $after) 'file untouched'

  Write-Host '- escapes quotes and backslashes'
  $script:AppStorage = $storage
  $null = Update-Consent -TargetEmail 'weird"name\path@example.com'
  $document = [IO.File]::ReadAllText($storage) | ConvertFrom-Json
  Check ($document.'agy.onboarding.lastLoginUsername' -eq 'weird"name\path@example.com') 'value round-trips'

  Write-Host '- missing key leaves the file alone'
  $other = Join-Path $tempRoot 'no_consent.json'
  $noKey = '{"sidebarWidth":320,"agy.onboarding.lastLoginIsGcpTos":false}'
  [IO.File]::WriteAllText($other, $noKey, (New-Object Text.UTF8Encoding($false)))
  $script:AppStorage = $other
  $result = Update-Consent -TargetEmail 'new@example.com'
  Check ($null -eq $result) 'returns null'
  Check (([IO.File]::ReadAllText($other)) -eq $noKey) 'file untouched'

  Write-Host '- missing file is not an error'
  $script:AppStorage = Join-Path $tempRoot 'absent.json'
  Check ($null -eq (Update-Consent -TargetEmail 'new@example.com')) 'returns null'
} finally {
  Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ""
if ($failures -eq 0) {
  Write-Host "$checks/$checks checks passed"
  exit 0
}
Write-Host "$failures of $checks check(s) failed"
exit 1
