#requires -Version 5.1
<#
  Which browser opens https:// links, and switching it.

  Windows has not let a program change a default association since 8: the
  choice lives in UserChoice behind a signature only the shell computes, so
  Chrome's, Edge's and Firefox's own "make default" only lead to Settings on
  Windows 10/11 as well. -Set therefore asks the browser itself first (its own
  switch, which does land the change on some builds) and, when the shell keeps
  the old handler, opens the one page in Settings where the pick is made.

  -List -Json         installed browsers, which one handles https now
  -Set <progId> -Json try to make that one the https handler
#>
param(
  [switch]$List,
  [string]$Set,
  [switch]$Json
)

$ErrorActionPreference = 'Stop'

$script:ProgId = ''

function Write-Json($value) {
  $value | ConvertTo-Json -Compress -Depth 6
}

function Get-UserChoiceProgId {
  param([string]$Scheme)
  $key = "HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\$Scheme\UserChoice"
  if (-not (Test-Path -LiteralPath $key)) { return '' }
  try { return [string](Get-ItemProperty -LiteralPath $key -ErrorAction Stop).ProgId } catch { return '' }
}

<#
  Which browser a handler belongs to, so the page can tag it (firefox purple,
  edge green, chrome yellow, brave red). Read off the ProgId, the name and the
  exe rather than a fixed table: a browser can be installed anywhere.
#>
function Get-BrowserFamily {
  param([string]$ProgId, [string]$Name, [string]$Exe)
  $leaf = ''
  if (-not [string]::IsNullOrWhiteSpace($Exe)) { $leaf = [IO.Path]::GetFileName($Exe) }
  $text = ("$ProgId $Name $leaf").ToLowerInvariant()
  if ($text -match 'brave') { return 'brave' }
  if ($text -match 'firefox|mozilla') { return 'firefox' }
  if ($text -match 'msedge|microsoft[ _-]?edge') { return 'edge' }
  if ($text -match 'chrome|chromium') { return 'chrome' }
  return ''
}

function Get-CommandExe {
  param([string]$Command)
  if ([string]::IsNullOrWhiteSpace($Command)) { return '' }
  $exe = $Command.Trim()
  if ($exe.StartsWith('"')) {
    $end = $exe.IndexOf('"', 1)
    if ($end -gt 1) { $exe = $exe.Substring(1, $end - 1) }
  } else {
    $space = $exe.IndexOf(' ')
    if ($space -gt 0) { $exe = $exe.Substring(0, $space) }
  }
  if ($exe -and (Test-Path -LiteralPath $exe)) { return $exe }
  return ''
}

<#
  Installed browsers are the StartMenuInternet clients: each one names the
  ProgId that owns https, the exe behind it and the name Windows knows it by.
  RegisteredApplications is not walked for this: on a real machine it carries
  thousands of AppX entries, each needing a registry lookup, and the browsers
  are listed here anyway.
#>
function Get-Browsers {
  $found = @{}
  foreach ($hive in @('HKCU:\Software', 'HKLM:\Software')) {
    $clientsKey = Join-Path $hive 'Clients\StartMenuInternet'
    if (-not (Test-Path -LiteralPath $clientsKey)) { continue }
    foreach ($client in Get-ChildItem -LiteralPath $clientsKey -ErrorAction SilentlyContinue) {
      $capabilities = Join-Path $client.PSPath 'Capabilities\URLAssociations'
      if (-not (Test-Path -LiteralPath $capabilities)) { continue }
      $urls = Get-ItemProperty -LiteralPath $capabilities -ErrorAction SilentlyContinue
      if (-not $urls.https) { continue }
      $progId = [string]$urls.https
      if ($found.ContainsKey($progId)) { continue }
      $name = [string](Get-ItemProperty -LiteralPath $client.PSPath -ErrorAction SilentlyContinue).'(default)'
      if ([string]::IsNullOrWhiteSpace($name)) { $name = $client.PSChildName }
      $command = ''
      $commandKey = Join-Path $client.PSPath 'shell\open\command'
      if (Test-Path -LiteralPath $commandKey) {
        $command = [string](Get-ItemProperty -LiteralPath $commandKey -ErrorAction SilentlyContinue).'(default)'
      }
      $found[$progId] = [pscustomobject]@{
        progId = $progId
        name   = $name
        exe    = Get-CommandExe $command
        app    = $client.PSChildName
        family = Get-BrowserFamily $progId $name (Get-CommandExe $command)
      }
    }
  }
  @($found.Values | Sort-Object -Property name)
}

function Get-BrowserByProgId {
  param([string]$ProgId)
  if ([string]::IsNullOrWhiteSpace($ProgId)) { return $null }
  $browsers = Get-Browsers
  return ($browsers | Where-Object { $_.progId -ieq $ProgId } | Select-Object -First 1)
}

function Get-NameForProgId {
  param([string]$ProgId, $Browser)
  if ($Browser -and $Browser.name) { return $Browser.name }
  if ([string]::IsNullOrWhiteSpace($ProgId)) { return '未设置' }
  $browsers = Get-Browsers
  $match = $browsers | Where-Object { $_.progId -ieq $ProgId } | Select-Object -First 1
  if ($match) { return $match.name }
  return $ProgId
}

<#
  Launched through WMI on purpose: a plain Start-Process for an ms-settings: URI
  hands our stdout pipe to Settings, which keeps it open and leaves the caller
  waiting until the user closes the window.
#>
function Open-DefaultAppsSettings {
  param([string]$RegisteredApp)
  $uri = 'ms-settings:defaultapps'
  if ([Environment]::OSVersion.Version.Build -ge 22000 -and -not [string]::IsNullOrWhiteSpace($RegisteredApp)) {
    $uri = "ms-settings:defaultapps?registeredAppUser=$([uri]::EscapeDataString($RegisteredApp))"
  }
  try {
    $command = 'cmd.exe /c start "" "' + $uri + '"'
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command } -ErrorAction Stop
    if ($created.ReturnValue -eq 0) { return $true }
  } catch { }
  try {
    Start-Process -FilePath $uri -WindowStyle Normal | Out-Null
    return $true
  } catch {
    return $false
  }
}

<# Each engine's own "make me the default" entry point. #>
function Invoke-BrowserSetDefault {
  param($Browser)
  if (-not $Browser.exe) { return $false }
  $leaf = [IO.Path]::GetFileNameWithoutExtension($Browser.exe).ToLowerInvariant()
  $arguments = switch ($leaf) {
    'chrome' { '--make-default-browser' }
    'msedge' { '--make-default-browser' }
    'firefox' { '-setDefaultBrowser' }
    default { '' }
  }
  if (-not $arguments) { return $false }
  try {
    Start-Process -FilePath $Browser.exe -ArgumentList $arguments | Out-Null
    return $true
  } catch {
    return $false
  }
}

function Get-StatusValue {
  $https = Get-UserChoiceProgId 'https'
  $browsers = Get-Browsers
  $current = $browsers | Where-Object { $_.progId -ieq $https } | Select-Object -First 1
  [pscustomobject]@{
    ok       = $true
    current  = [pscustomobject]@{
      progId = $https
      name   = Get-NameForProgId $https $current
      family = if ($current) { $current.family } else { '' }
    }
    browsers = @($browsers | ForEach-Object {
        [pscustomobject]@{
          progId = $_.progId
          name   = $_.name
          exe    = $_.exe
          family = $_.family
          isCurrent = ($_.progId -ieq $https)
        }
      })
  }
}

try {
  if ([string]::IsNullOrWhiteSpace($Set)) {
    Write-Json (Get-StatusValue)
    exit 0
  }

  $target = Get-BrowserByProgId $Set
  if (-not $target) { throw "没有这个浏览器：$Set" }

  $before = Get-UserChoiceProgId 'https'
  if ($before -ieq $target.progId) {
    Write-Json ([pscustomobject]@{
        ok        = $true
        switched  = $false
        already   = $true
        https     = [pscustomobject]@{ progId = $before; name = $target.name }
        message   = "$($target.name) 已经是 https 的默认应用。"
      })
    exit 0
  }

  $asked = Invoke-BrowserSetDefault $target
  if ($asked) {
    $deadline = (Get-Date).AddSeconds(6)
    while ((Get-Date) -lt $deadline) {
      if ((Get-UserChoiceProgId 'https') -ieq $target.progId) { break }
      Start-Sleep -Milliseconds 500
    }
  }

  $after = Get-UserChoiceProgId 'https'
  $switched = ($after -ieq $target.progId)
  $opened = $false
  if (-not $switched) { $opened = Open-DefaultAppsSettings $target.app }

  $message = if ($switched) {
    "https 默认应用已切成 $($target.name)。"
  } elseif ($opened) {
    "系统不允许程序静默改默认浏览器（UserChoice 要系统的签名，Chrome/Edge/Firefox 也都只能跳设置），已在「默认应用」里打开 $($target.name)，在那里点一下「设为默认」。"
  } else {
    "没能切到 $($target.name)：请手动到 设置 › 应用 › 默认应用 › 按链接类型 › HTTPS 里选它。"
  }

  Write-Json ([pscustomobject]@{
      ok       = $true
      switched = $switched
      opened   = $opened
      asked    = $asked
      https    = [pscustomobject]@{ progId = $after; name = Get-NameForProgId $after $null }
      target   = [pscustomobject]@{ progId = $target.progId; name = $target.name }
      message  = $message
    })
  exit 0
} catch {
  $message = $_.Exception.Message
  if ($Json) { Write-Json ([pscustomobject]@{ ok = $false; message = $message }) }
  else { Write-Error $message }
  exit 1
}
