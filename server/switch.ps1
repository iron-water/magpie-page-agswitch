#requires -Version 5.1
<#
  Lists the accounts stored by magpie's agy-cli plugin and switches
  Antigravity desktop to one of them: closes the app, writes the shared
  gemini:antigravity credential (and the CLI token fallback), updates the
  consent slot, opens the app and verifies the signed-in email.

  -List -Json           {"ok":true,"accounts":[...],"current":{...},"live":""}
  -Status -Json         what the app, the credential and the storage each say
  -Email <mail> -Json   switch, then {"ok","verified","live","warning"?}
#>
param(
  [string]$Email,
  [switch]$List,
  [switch]$Status,
  [switch]$Json
)

$ErrorActionPreference = 'Stop'

function Get-EnvOr {
  param([string]$Name, [string]$Default)
  $value = [Environment]::GetEnvironmentVariable($Name)
  if ([string]::IsNullOrWhiteSpace($value)) { return $Default }
  $value
}

$script:UserHome = if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $HOME } else { $env:USERPROFILE }
$script:LocalAppData = if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { Join-Path $script:UserHome 'AppData\Local' } else { $env:LOCALAPPDATA }
$script:RoamingAppData = if ([string]::IsNullOrWhiteSpace($env:APPDATA)) { Join-Path $script:UserHome 'AppData\Roaming' } else { $env:APPDATA }

$script:AccountsRoot = Get-EnvOr 'AGSWITCH_ACCOUNTS_ROOT' ''
if ([string]::IsNullOrWhiteSpace($script:AccountsRoot)) {
  $newRoot = Join-Path $script:UserHome '.local\state\agy-bridge\accounts'
  $oldRoot = Join-Path $script:UserHome '.local\state\magpie-agy-bridge\accounts'
  if (Test-Path -LiteralPath $newRoot) { $script:AccountsRoot = $newRoot }
  elseif (Test-Path -LiteralPath $oldRoot) { $script:AccountsRoot = $oldRoot }
  else { $script:AccountsRoot = $newRoot }
}
$script:CredTarget = Get-EnvOr 'AGSWITCH_CRED_TARGET' 'gemini:antigravity'
$script:CredUser = Get-EnvOr 'AGSWITCH_CRED_USER' 'antigravity'
$script:AppStorage = Get-EnvOr 'AGSWITCH_APP_STORAGE' (Join-Path $script:RoamingAppData 'Antigravity\app_storage.json')
$script:AgyToken = Get-EnvOr 'AGSWITCH_AGY_TOKEN' (Join-Path $script:UserHome '.gemini\antigravity-cli\antigravity-oauth-token')
$script:AgentDaemon = Get-EnvOr 'AGSWITCH_DAEMON' (Join-Path $script:UserHome '.gemini\antigravity\daemon')
$script:AppExe = $null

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

function Get-EmailFromDocument {
  param($Document)
  if ($null -eq $Document) { return '' }
  $property = $Document.PSObject.Properties['id_token_email']
  if (-not $property) { return '' }
  [string]$property.Value
}

function Read-CredentialEmail {
  try {
    $snapshot = [AgSwitchPage.Cred]::Read($script:CredTarget)
  } catch {
    return ''
  }
  if (-not $snapshot.Exists) { return '' }
  try { return Get-EmailFromDocument ($snapshot.Payload | ConvertFrom-Json) } catch { return '' }
}

function Read-Current {
  $snapshot = [AgSwitchPage.Cred]::Read($script:CredTarget)
  if (-not $snapshot.Exists) { return $null }
  $email = ''
  $expiry = ''
  try {
    $document = $snapshot.Payload | ConvertFrom-Json
    $email = Get-EmailFromDocument $document
    $tokenProperty = $document.PSObject.Properties['token']
    if ($tokenProperty -and $tokenProperty.Value) {
      $expiryProperty = $tokenProperty.Value.PSObject.Properties['expiry']
      if ($expiryProperty) { $expiry = [string]$expiryProperty.Value }
    }
  } catch { }
  [pscustomobject]@{ email = $email; expiry = $expiry }
}

function Read-StorageEmail {
  if (-not (Test-Path -LiteralPath $script:AppStorage)) { return '' }
  try {
    $document = [IO.File]::ReadAllText($script:AppStorage) | ConvertFrom-Json
  } catch {
    return ''
  }
  $property = @($document.PSObject.Properties | Where-Object {
      $_.Name -match '^(agy|jetski)\.onboarding\.lastLoginUsername$'
    }) | Select-Object -First 1
  if (-not $property) { return '' }
  [string]$property.Value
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
    $email = Get-EmailFromDocument $document
    if ([string]::IsNullOrWhiteSpace($email)) { continue }
    $expiry = ''
    $expiryProperty = $token.PSObject.Properties['expiry']
    if ($expiryProperty) { $expiry = [string]$expiryProperty.Value }
    $writtenAt = [datetime]::MinValue
    try { $writtenAt = (New-Object IO.FileInfo($file)).LastWriteTimeUtc } catch { }
    $rows += [pscustomobject]@{
      email  = $email
      expiry = $expiry
      home   = $directory.Name
      raw    = $raw
      at     = $writtenAt
    }
  }
  @($rows | Group-Object -Property { $_.email.ToLowerInvariant() } | ForEach-Object {
      $_.Group | Sort-Object -Property @{ Expression = { $_.at }; Descending = $true } | Select-Object -First 1
    } | Sort-Object -Property email)
}

function Get-HubFiles {
  if (-not (Test-Path -LiteralPath $script:AgentDaemon)) { return @() }
  @(Get-ChildItem -LiteralPath $script:AgentDaemon -Filter 'hub_*.json' -ErrorAction SilentlyContinue |
      Sort-Object -Property LastWriteTimeUtc -Descending)
}

function Read-Hub {
  param($File)
  try { return ([IO.File]::ReadAllText($File.FullName) | ConvertFrom-Json) } catch { return $null }
}

function Get-HubPid {
  param($Hub)
  $pidValue = 0
  if (-not $Hub -or -not $Hub.pid) { return 0 }
  if (-not [int]::TryParse([string]$Hub.pid, [ref]$pidValue)) { return 0 }
  $pidValue
}

function Test-AntigravityHelper {
  param($Process)
  if (-not $Process) { return $false }
  if ($Process.ProcessName -like 'language_server*') { return $true }
  if ($Process.ProcessName -like 'agy-desktop-helper*') { return $true }
  try {
    $exePath = $Process.Path
  } catch {
    $exePath = ''
  }
  if ([string]::IsNullOrWhiteSpace($exePath)) { return $false }
  foreach ($root in @(
      (Join-Path $script:LocalAppData 'Programs\antigravity'),
      (Join-Path $script:LocalAppData 'Programs\Antigravity'))) {
    if ($exePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

<#
  A crash leaves the language server running. The app then re-attaches to that
  orphan on the next start and keeps the previous account, so a switch looks
  like it did nothing. The daemon hub files name those pids; only processes that
  really are Antigravity helpers are ended.
#>
function Stop-Helpers {
  $targets = New-Object System.Collections.Generic.List[int]
  foreach ($file in (Get-HubFiles)) {
    $hubPid = Get-HubPid (Read-Hub $file)
    if ($hubPid -gt 0) { $targets.Add($hubPid) }
  }
  foreach ($process in @(Get-Process -Name 'agy-desktop-helper' -ErrorAction SilentlyContinue)) {
    $targets.Add($process.Id)
  }
  $killed = @()
  foreach ($processId in @($targets | Sort-Object -Unique)) {
    if ($processId -eq $PID) { continue }
    $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
    if (-not $process) { continue }
    if (-not (Test-AntigravityHelper $process)) { continue }
    try {
      Stop-Process -Id $processId -Force -ErrorAction Stop
      $killed += $processId
    } catch { }
  }
  if ($killed.Count -gt 0) { Start-Sleep -Milliseconds 600 }
  $killed
}

function Get-LiveSession {
  param([datetime]$SinceUtc = [datetime]::MinValue)
  foreach ($file in (Get-HubFiles | Select-Object -First 12)) {
    if ($SinceUtc -ne [datetime]::MinValue -and $file.LastWriteTimeUtc -lt $SinceUtc) { continue }
    $hub = Read-Hub $file
    $hubPid = Get-HubPid $hub
    if ($hubPid -le 0) { continue }
    if (-not $hub.httpPort -or -not $hub.csrfToken) { continue }
    $process = Get-Process -Id $hubPid -ErrorAction SilentlyContinue
    if (-not $process) { continue }
    if (-not (Test-AntigravityHelper $process)) { continue }
    try {
      $response = Invoke-RestMethod -Method Post -TimeoutSec 4 `
        -Uri ("http://127.0.0.1:{0}/exa.language_server_pb.LanguageServerService/GetUserStatus" -f $hub.httpPort) `
        -ContentType 'application/json' `
        -Headers @{ 'x-antigravity-csrf-token' = [string]$hub.csrfToken } `
        -Body '{}'
      if ($response.userStatus -and $response.userStatus.email) {
        return [pscustomobject]@{
          email = [string]$response.userStatus.email
          pid   = $hubPid
          port  = [int]$hub.httpPort
        }
      }
    } catch { }
  }
  return $null
}

function Resolve-AppExe {
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($env:AGSWITCH_APP_EXE) { $candidates.Add($env:AGSWITCH_APP_EXE) }
  foreach ($process in @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue)) {
    try {
      if ($process.Path) { $candidates.Add($process.Path) }
    } catch { }
  }
  $candidates.Add((Join-Path $script:LocalAppData 'Programs\antigravity\Antigravity.exe'))
  $candidates.Add((Join-Path $script:LocalAppData 'Programs\Antigravity\Antigravity.exe'))
  if ($env:ProgramFiles) { $candidates.Add((Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe')) }
  if (${env:ProgramFiles(x86)}) { $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'Antigravity\Antigravity.exe')) }
  foreach ($candidate in $candidates) {
    if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
    if (Test-Path -LiteralPath $candidate) { return (Resolve-Path -LiteralPath $candidate).Path }
  }
  return $null
}

function Update-Consent {
  param([string]$TargetEmail)
  if (-not (Test-Path -LiteralPath $script:AppStorage)) { return $null }
  $before = [IO.File]::ReadAllText($script:AppStorage)
  if ([string]::IsNullOrWhiteSpace($before)) { return $null }
  # Rewrite only the two consent values. Re-serialising the whole file (25 KB of
  # Antigravity's own UI state) risked reshaping keys the app owns.
  $pattern = '("(?:agy|jetski)\.onboarding\.lastLoginUsername"\s*:\s*")(?:[^"\\]|\\.)*(")'
  if (-not [regex]::IsMatch($before, $pattern)) { return $null }
  $escaped = $TargetEmail.Replace('\', '\\').Replace('"', '\"')
  $replacement = '$1' + $escaped.Replace('$', '$$') + '$2'
  $after = [regex]::Replace($before, $pattern, $replacement)
  if ($after -eq $before) { return $null }
  try {
    $null = $after | ConvertFrom-Json
  } catch {
    throw 'app_storage.json 改写后不是合法 JSON，已放弃写入'
  }
  $temp = "$($script:AppStorage).agswitch.tmp"
  [IO.File]::WriteAllText($temp, $after, (New-Object Text.UTF8Encoding($false)))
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

function Get-AntigravityProcesses {
  @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue)
}

function Stop-Antigravity {
  $processes = Get-AntigravityProcesses
  if ($processes.Count -gt 0) {
    $visible = @($processes | Where-Object { $_.MainWindowHandle -ne 0 })
    if ($visible.Count -gt 0) {
      # A window means the user may have unsaved work: ask, then wait.
      foreach ($process in $visible) {
        try { $null = $process.CloseMainWindow() } catch { }
      }
      $deadline = (Get-Date).AddSeconds(20)
      while ((Get-Date) -lt $deadline) {
        if ((Get-AntigravityProcesses).Count -eq 0) { break }
        Start-Sleep -Milliseconds 400
      }
    }
    $left = Get-AntigravityProcesses
    if ($left.Count -gt 0) {
      # Re-check after the wait: an app that closed into the tray has no window
      # any more, and neither has a hung instance. Only windowless leftovers are
      # ended, because nothing can be unsaved there.
      $stillVisible = @($left | Where-Object { $_.MainWindowHandle -ne 0 })
      if ($stillVisible.Count -gt 0) {
        throw 'Antigravity 没有退出（窗口还开着，可能在等保存确认）。请保存并关闭 Antigravity 后重试。'
      }
      # A hung process can refuse the first request and take seconds to
      # disappear, so ask repeatedly through two independent paths.
      $deadline = (Get-Date).AddSeconds(30)
      while ((Get-Date) -lt $deadline) {
        $left = Get-AntigravityProcesses
        if ($left.Count -eq 0) { break }
        foreach ($process in $left) {
          try {
            Stop-Process -Id $process.Id -Force -ErrorAction Stop
          } catch {
            try { $null = & taskkill.exe /F /PID $process.Id 2>&1 } catch { }
          }
        }
        Start-Sleep -Milliseconds 700
      }
      $left = Get-AntigravityProcesses
      if ($left.Count -gt 0) {
        $ids = ($left | ForEach-Object { $_.Id }) -join ', '
        $reason = ''
        foreach ($process in $left) {
          try { Stop-Process -Id $process.Id -Force -ErrorAction Stop } catch { $reason = $_.Exception.Message }
        }
        if ($reason -match 'denied|拒绝') {
          throw "Antigravity 没有退出（PID $ids，拒绝访问）。它可能以管理员身份运行：请在任务管理器里结束它，或用管理员身份启动 magpie 后重试。"
        }
        throw "Antigravity 没有退出（PID $ids）。请结束该进程后重试。"
      }
    }
  }
  $null = Stop-Helpers
}

function Start-Antigravity {
  if (-not $script:AppExe) { $script:AppExe = Resolve-AppExe }
  if (-not $script:AppExe) {
    throw "找不到 Antigravity。可用环境变量 AGSWITCH_APP_EXE 指定 Antigravity.exe 的路径。"
  }
  $workdir = Split-Path -Parent $script:AppExe
  Start-Process -FilePath $script:AppExe -WorkingDirectory $workdir -PassThru
}

function Wait-Account {
  param([string]$TargetEmail, [datetime]$SinceUtc, [int]$TimeoutSeconds = 60)
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $sawApp = $false
  $lastLive = ''
  while ((Get-Date) -lt $deadline) {
    if ((Get-AntigravityProcesses).Count -gt 0) { $sawApp = $true }
    $live = Get-LiveSession -SinceUtc $SinceUtc
    if ($live) {
      $lastLive = $live.email
      if ($live.email -ieq $TargetEmail) {
        return [pscustomobject]@{ verified = $true; live = $live.email; appRunning = $true; sawApp = $true }
      }
    }
    Start-Sleep -Seconds 2
  }
  $running = (Get-AntigravityProcesses).Count -gt 0
  if (-not $lastLive) {
    $any = Get-LiveSession
    if ($any) { $lastLive = $any.email }
  }
  [pscustomobject]@{ verified = $false; live = $lastLive; appRunning = $running; sawApp = $sawApp }
}

function Switch-Account {
  param($Target)
  $live = Get-LiveSession
  if ($live -and $live.email -ieq $Target.email) {
    return [pscustomobject]@{ ok = $true; already = $true; verified = $true; email = $Target.email; live = $live.email }
  }

  if (-not $script:AppExe) { $script:AppExe = Resolve-AppExe }
  $wasRunning = (Get-AntigravityProcesses).Count -gt 0
  Stop-Antigravity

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
      if ($wasRunning) { $null = Start-Antigravity }
    } catch { }
    throw
  }

  $startedAt = (Get-Date).ToUniversalTime().AddSeconds(-2)
  try {
    $null = Start-Antigravity
  } catch {
    return [pscustomobject]@{
      ok        = $false
      email     = $Target.email
      switched  = $true
      verified  = $false
      message   = "账号已写入，但启动 Antigravity 失败：$($_.Exception.Message)"
    }
  }

  $wait = Wait-Account -TargetEmail $Target.email -SinceUtc $startedAt
  if ($wait.verified) {
    return [pscustomobject]@{
      ok         = $true
      email      = $Target.email
      verified   = $true
      live       = $wait.live
      restarted  = $true
    }
  }
  if (-not $wait.appRunning) {
    $why = 'Antigravity 启动后又退出了，可能被残留实例或单实例锁接管'
  } elseif ($wait.live) {
    $why = "Antigravity 报告的登录账号是 $($wait.live)"
  } else {
    $why = 'Antigravity 还没有报告登录账号'
  }
  [pscustomobject]@{
    ok         = $true
    email      = $Target.email
    verified   = $false
    live       = $wait.live
    restarted  = $true
    warning    = "凭据已切换，但未能确认登录账号：$why。请在 Antigravity 里核对右上角账号。"
  }
}

try {
  if ($List) {
    $current = Read-Current
    $live = Get-LiveSession
    $liveEmail = ''
    if ($live) { $liveEmail = $live.email }
    Write-Json ([pscustomobject]@{
        ok       = $true
        accounts = @(Get-Accounts | Select-Object email, expiry, home)
        current  = $current
        live     = $liveEmail
      })
    exit 0
  }

  if ($Status) {
    $live = Get-LiveSession
    $liveEmail = ''
    if ($live) { $liveEmail = $live.email }
    $appExe = $script:AppExe
    if (-not $appExe) { $appExe = Resolve-AppExe }
    Write-Json ([pscustomobject]@{
        ok           = $true
        live         = $liveEmail
        credential   = Read-CredentialEmail
        storage      = Read-StorageEmail
        appExe       = $appExe
        appRunning   = (Get-AntigravityProcesses).Count -gt 0
        accounts     = @(Get-Accounts).Count
        accountsRoot = $script:AccountsRoot
        daemon       = $script:AgentDaemon
      })
    exit 0
  }

  if ([string]::IsNullOrWhiteSpace($Email)) {
    throw '用法：switch.ps1 -List -Json、-Status -Json 或 -Email <账号> -Json'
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
