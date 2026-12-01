#requires -Version 5.1
<#
  Lists the accounts stored by magpie's agy-cli plugin and switches
  Antigravity desktop to one of them: closes the app, writes the shared
  gemini:antigravity credential (and the CLI token fallback), updates the
  consent slot, opens the app and verifies the signed-in email.

  -List -Json    {"ok":true,"accounts":[...],"current":{...}}
  -Email <mail> -Json   switch, then the same shape with ok/verified
#>
param(
  [string]$Email,
  [switch]$List,
  [switch]$Json
)

$ErrorActionPreference = 'Stop'

$script:AccountsRoot = Join-Path $env:USERPROFILE '.local\state\magpie-agy-bridge\accounts'
$script:CredTarget = 'gemini:antigravity'
$script:CredUser = 'antigravity'
$script:AppStorage = Join-Path $env:APPDATA 'Antigravity\app_storage.json'
$script:AgyToken = Join-Path $env:USERPROFILE '.gemini\antigravity-cli\antigravity-oauth-token'
$script:AgentDaemon = Join-Path $env:USERPROFILE '.gemini\antigravity\daemon'
$script:AppExe = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'

if (-not ('AgSwitchPage.Cred' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace AgSwitchPage
{
    public sealed class Snapshot
    {
        public bool Exists { get; set; }
        public string Payload { get; set; }
        public uint Persist { get; set; }
    }

    public static class Cred
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct CREDENTIALW
        {
            public uint Flags;
            public uint Type;
            [MarshalAs(UnmanagedType.LPWStr)] public string TargetName;
            [MarshalAs(UnmanagedType.LPWStr)] public string Comment;
            public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
            public uint CredentialBlobSize;
            public IntPtr CredentialBlob;
            public uint Persist;
            public uint AttributeCount;
            public IntPtr Attributes;
            [MarshalAs(UnmanagedType.LPWStr)] public string TargetAlias;
            [MarshalAs(UnmanagedType.LPWStr)] public string UserName;
        }

        [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);

        [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CredWriteW(ref CREDENTIALW credential, uint flags);

        [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CredDeleteW(string target, uint type, uint flags);

        [DllImport("advapi32.dll")]
        private static extern void CredFree(IntPtr credential);

        public static Snapshot Read(string target)
        {
            IntPtr pointer;
            if (!CredReadW(target, 1, 0, out pointer))
            {
                int error = Marshal.GetLastWin32Error();
                if (error == 1168) return new Snapshot { Exists = false, Payload = "" };
                throw new Win32Exception(error, "CredReadW failed for " + target);
            }
            try
            {
                CREDENTIALW value = (CREDENTIALW)Marshal.PtrToStructure(pointer, typeof(CREDENTIALW));
                if (value.CredentialBlobSize > 1024 * 1024)
                    throw new InvalidOperationException("credential payload is unreasonably large");
                byte[] bytes = new byte[value.CredentialBlobSize];
                if (bytes.Length > 0) Marshal.Copy(value.CredentialBlob, bytes, 0, bytes.Length);
                try
                {
                    return new Snapshot
                    {
                        Exists = true,
                        Payload = Encoding.UTF8.GetString(bytes),
                        Persist = value.Persist
                    };
                }
                finally
                {
                    Array.Clear(bytes, 0, bytes.Length);
                }
            }
            finally
            {
                CredFree(pointer);
            }
        }

        public static void Write(string target, string user, string payload, uint persist)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(payload);
            IntPtr blob = Marshal.AllocHGlobal(bytes.Length == 0 ? 1 : bytes.Length);
            try
            {
                if (bytes.Length > 0) Marshal.Copy(bytes, 0, blob, bytes.Length);
                CREDENTIALW value = new CREDENTIALW
                {
                    Flags = 0,
                    Type = 1,
                    TargetName = target,
                    Comment = null,
                    CredentialBlobSize = (uint)bytes.Length,
                    CredentialBlob = blob,
                    Persist = persist,
                    AttributeCount = 0,
                    Attributes = IntPtr.Zero,
                    TargetAlias = null,
                    UserName = user
                };
                if (!CredWriteW(ref value, 0))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CredWriteW failed for " + target);
            }
            finally
            {
                for (int i = 0; i < bytes.Length; i++) Marshal.WriteByte(blob, i, 0);
                Marshal.FreeHGlobal(blob);
                Array.Clear(bytes, 0, bytes.Length);
            }
        }

        public static bool Delete(string target)
        {
            if (CredDeleteW(target, 1, 0)) return true;
            int error = Marshal.GetLastWin32Error();
            if (error == 1168) return false;
            throw new Win32Exception(error, "CredDeleteW failed for " + target);
        }
    }
}
'@
}

function Write-Json($value) {
  $value | ConvertTo-Json -Compress -Depth 6
}

function Read-Current {
  $snapshot = [AgSwitchPage.Cred]::Read($script:CredTarget)
  if (-not $snapshot.Exists) { return $null }
  $email = ''
  $expiry = ''
  try {
    $document = $snapshot.Payload | ConvertFrom-Json
    $emailProperty = $document.PSObject.Properties['id_token_email']
    if ($emailProperty) { $email = [string]$emailProperty.Value }
    $tokenProperty = $document.PSObject.Properties['token']
    if ($tokenProperty -and $tokenProperty.Value) {
      $expiryProperty = $tokenProperty.Value.PSObject.Properties['expiry']
      if ($expiryProperty) { $expiry = [string]$expiryProperty.Value }
    }
  } catch { }
  [pscustomobject]@{ email = $email; expiry = $expiry }
}

function Get-Accounts {
  if (-not (Test-Path -LiteralPath $script:AccountsRoot)) {
    throw "magpie 的 agy 账号目录不存在：$($script:AccountsRoot)"
  }
  $rows = @()
  foreach ($directory in Get-ChildItem -LiteralPath $script:AccountsRoot -Directory) {
    $file = Join-Path $directory.FullName '.gemini\antigravity-cli\antigravity-oauth-token'
    if (-not (Test-Path -LiteralPath $file)) { continue }
    try {
      $raw = [IO.File]::ReadAllText($file)
      $document = $raw | ConvertFrom-Json
    } catch { continue }
    $tokenProperty = $document.PSObject.Properties['token']
    if (-not $tokenProperty -or -not $tokenProperty.Value) { continue }
    $token = $tokenProperty.Value
    $refreshProperty = $token.PSObject.Properties['refresh_token']
    if (-not $refreshProperty -or [string]::IsNullOrEmpty([string]$refreshProperty.Value)) { continue }
    $emailProperty = $document.PSObject.Properties['id_token_email']
    $email = if ($emailProperty) { [string]$emailProperty.Value } else { '' }
    if ([string]::IsNullOrWhiteSpace($email)) { continue }
    $expiry = ''
    $expiryProperty = $token.PSObject.Properties['expiry']
    if ($expiryProperty) { $expiry = [string]$expiryProperty.Value }
    $rows += [pscustomobject]@{
      email  = $email
      expiry = $expiry
      home   = $directory.Name
      raw    = $raw
      at     = (Get-Item -LiteralPath $file).LastWriteTimeUtc
    }
  }
  @($rows | Group-Object -Property email | ForEach-Object {
      $_.Group | Sort-Object -Property @{ Expression = { $_.at }; Descending = $true } | Select-Object -First 1
    } | Sort-Object -Property email)
}

function Update-Consent {
  param([string]$TargetEmail)
  if (-not (Test-Path -LiteralPath $script:AppStorage)) { return $null }
  $before = [IO.File]::ReadAllText($script:AppStorage)
  $document = $before | ConvertFrom-Json
  $keys = @($document.PSObject.Properties | Where-Object {
      $_.Name -match '^(agy|jetski)\.onboarding\.lastLoginUsername$'
    })
  if ($keys.Count -eq 0) { return $null }
  foreach ($key in $keys) { $key.Value = $TargetEmail }
  $text = $document | ConvertTo-Json -Depth 100 -Compress
  $temp = "$($script:AppStorage).agswitch.tmp"
  [IO.File]::WriteAllText($temp, $text, (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $temp -Destination $script:AppStorage -Force
  $before
}

function Write-AgyToken {
  param([string]$Payload)
  $directory = Split-Path -Parent $script:AgyToken
  if (-not (Test-Path -LiteralPath $directory)) {
    New-Item -ItemType Directory -Force -Path $directory | Out-Null
  }
  $state = [pscustomobject]@{ existed = $false; before = $null }
  if (Test-Path -LiteralPath $script:AgyToken) {
    $state.existed = $true
    $state.before = [IO.File]::ReadAllBytes($script:AgyToken)
  }
  $temp = "$($script:AgyToken).agswitch.tmp"
  [IO.File]::WriteAllText($temp, $Payload, (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $temp -Destination $script:AgyToken -Force
  $state
}

function Restore-AgyToken {
  param($State)
  if ($null -eq $State) { return }
  if ($State.existed) {
    [IO.File]::WriteAllBytes($script:AgyToken, $State.before)
  } elseif (Test-Path -LiteralPath $script:AgyToken) {
    Remove-Item -LiteralPath $script:AgyToken -Force
  }
}

function Stop-Antigravity {
  $processes = @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue)
  if ($processes.Count -eq 0) { return }
  foreach ($process in $processes) {
    try { $null = $process.CloseMainWindow() } catch { }
  }
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    if (@(Get-Process -Name Antigravity -ErrorAction SilentlyContinue).Count -eq 0) { break }
    Start-Sleep -Milliseconds 400
  }
  $left = @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue)
  if ($left.Count -gt 0) {
    # A window that closed into the tray leaves no MainWindowHandle; end it,
    # as the app's own Restart does. A process still showing a window may be
    # asking something (a save prompt): never force that.
    $visible = @($left | Where-Object { $_.MainWindowHandle -ne 0 })
    if ($visible.Count -eq 0) {
      $left | Stop-Process -Force -ErrorAction SilentlyContinue
      $deadline = (Get-Date).AddSeconds(10)
      while ((Get-Date) -lt $deadline) {
        if (@(Get-Process -Name Antigravity -ErrorAction SilentlyContinue).Count -eq 0) { break }
        Start-Sleep -Milliseconds 300
      }
      $left = @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue)
    }
  }
  if ($left.Count -gt 0) {
    throw 'Antigravity 没有退出（可能有未保存对话框）。请保存并关闭 Antigravity 后重试。'
  }
  $servers = @(Get-Process -Name language_server -ErrorAction SilentlyContinue)
  if ($servers.Count -gt 0) {
    $servers | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 800
  }
}

function Start-Antigravity {
  if (-not (Test-Path -LiteralPath $script:AppExe)) {
    throw "找不到 Antigravity：$($script:AppExe)"
  }
  Start-Process -FilePath $script:AppExe | Out-Null
}

function Get-UserStatus {
  if (-not (Test-Path -LiteralPath $script:AgentDaemon)) { return $null }
  $files = @(Get-ChildItem -LiteralPath $script:AgentDaemon -Filter 'hub_*.json' -ErrorAction SilentlyContinue |
      Sort-Object -Property LastWriteTime -Descending | Select-Object -First 5)
  foreach ($file in $files) {
    try { $daemon = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json } catch { continue }
    if (-not $daemon.pid -or -not $daemon.httpPort -or -not $daemon.csrfToken) { continue }
    $process = Get-Process -Id ([int]$daemon.pid) -ErrorAction SilentlyContinue
    if (-not $process -or $process.ProcessName -notlike 'language_server*') { continue }
    try {
      $response = Invoke-RestMethod -Method Post -TimeoutSec 4 `
        -Uri ("http://127.0.0.1:{0}/exa.language_server_pb.LanguageServerService/GetUserStatus" -f $daemon.httpPort) `
        -ContentType 'application/json' `
        -Headers @{ 'x-antigravity-csrf-token' = [string]$daemon.csrfToken } `
        -Body '{}'
      if ($response.userStatus) { return [string]$response.userStatus.email }
    } catch { }
  }
  return $null
}

function Wait-Account {
  param([string]$TargetEmail)
  $deadline = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $deadline) {
    $live = Get-UserStatus
    if ($live -and $live -ieq $TargetEmail) { return $true }
    Start-Sleep -Seconds 2
  }
  return $false
}

function Switch-Account {
  param($Target)
  $current = Read-Current
  if ($current -and $current.email -ieq $Target.email) {
    return [pscustomobject]@{ ok = $true; already = $true; message = '已经是当前账号' }
  }

  $wasRunning = @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue).Count -gt 0
  if ($wasRunning) { Stop-Antigravity }

  $beforeCredential = [AgSwitchPage.Cred]::Read($script:CredTarget)
  $beforeToken = $null
  $beforeConsent = $null
  $payload = $Target.raw.Trim()
  $null = $payload | ConvertFrom-Json

  try {
    $persist = if ($beforeCredential.Exists -and $beforeCredential.Persist -ne 0) { $beforeCredential.Persist } else { [uint32]2 }
    [AgSwitchPage.Cred]::Write($script:CredTarget, $script:CredUser, $payload, [uint32]$persist)
    $readBack = [AgSwitchPage.Cred]::Read($script:CredTarget)
    if (-not $readBack.Exists -or $readBack.Payload -ne $payload) {
      throw '凭据写入后回读不一致'
    }
    $beforeToken = Write-AgyToken -Payload $payload
    $beforeConsent = Update-Consent -TargetEmail $Target.email
  } catch {
    try {
      if ($beforeCredential.Exists) {
        $rollbackPersist = if ($beforeCredential.Persist -ne 0) { $beforeCredential.Persist } else { [uint32]2 }
        [AgSwitchPage.Cred]::Write($script:CredTarget, $script:CredUser, $beforeCredential.Payload, [uint32]$rollbackPersist)
      } else {
        [void][AgSwitchPage.Cred]::Delete($script:CredTarget)
      }
      Restore-AgyToken -State $beforeToken
      if ($null -ne $beforeConsent) {
        [IO.File]::WriteAllText($script:AppStorage, $beforeConsent, (New-Object Text.UTF8Encoding($false)))
      }
      if ($wasRunning) { Start-Antigravity }
    } catch { }
    throw
  }

  try {
    Start-Antigravity
    $verified = Wait-Account -TargetEmail $Target.email
    [pscustomobject]@{ ok = $true; email = $Target.email; verified = $verified; restarted = $true }
  } catch {
    [pscustomobject]@{ ok = $false; email = $Target.email; switched = $true; message = "账号已切换，但启动 Antigravity 失败：$($_.Exception.Message)" }
  }
}

try {
  if ($List) {
    $current = Read-Current
    Write-Json ([pscustomobject]@{
        ok       = $true
        accounts = @(Get-Accounts | Select-Object email, expiry, home)
        current  = $current
      })
    exit 0
  }

  if ([string]::IsNullOrWhiteSpace($Email)) {
    throw '用法：switch.ps1 -List -Json 或 -Email <账号> -Json'
  }

  $target = @(Get-Accounts | Where-Object { $_.email -ieq $Email }) | Select-Object -First 1
  if (-not $target) { throw "没有这个账号：$Email" }

  $result = Switch-Account -Target $target
  Write-Json $result
  if ($result.ok) { exit 0 }
  exit 1
} catch {
  $message = $_.Exception.Message
  if ($Json) { Write-Json ([pscustomobject]@{ ok = $false; message = $message }) }
  else { Write-Error $message }
  exit 1
}
