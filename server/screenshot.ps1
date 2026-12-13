# Screenshot of the window the user is looking at, saved as a PNG in their
# Downloads folder. The page calls this when the screenshot button is clicked:
# the plugin page runs inside magpie's window, so the foreground window at that
# moment is the window holding the page. If there is none (or it is too small to
# be a window), the whole desktop is taken instead.
#
# CopyFromScreen rather than PrintWindow: magpie draws with the GPU, and
# PrintWindow hands back a black frame for accelerated windows.
param(
  [string]$OutDir = "",
  [int]$DelayMs = 350
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public struct AGSWITCH_RECT { public int Left; public int Top; public int Right; public int Bottom; }
public class AgSwitchWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out AGSWITCH_RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@

[void][AgSwitchWin]::SetProcessDPIAware()
# the click that asked for this has to finish painting first
if ($DelayMs -gt 0) { Start-Sleep -Milliseconds $DelayMs }

$bounds = $null
try {
  $handle = [AgSwitchWin]::GetForegroundWindow()
  $rect = New-Object AGSWITCH_RECT
  if ($handle -ne [IntPtr]::Zero -and [AgSwitchWin]::GetWindowRect($handle, [ref]$rect)) {
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    if ($width -ge 480 -and $height -ge 360) {
      $bounds = [System.Drawing.Rectangle]::new($rect.Left, $rect.Top, $width, $height)
    }
  }
} catch {
  # fall through to the whole desktop
}
if (-not $bounds) { $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen }

$bitmap = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
} finally {
  $graphics.Dispose()
}

$directory = $OutDir
if (-not $directory) {
  try {
    $shell = New-Object -ComObject Shell.Application
    $directory = $shell.NameSpace(10).Self.Path
  } catch {
    $directory = ""
  }
}
if (-not $directory -or -not (Test-Path -LiteralPath $directory)) {
  $directory = Join-Path $env:USERPROFILE "Downloads"
}
New-Item -ItemType Directory -Force -Path $directory | Out-Null

$file = Join-Path $directory ("antigravity-accounts-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".png")
try {
  $bitmap.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $bitmap.Dispose()
}

@{ ok = $true; path = $file; width = $bounds.Width; height = $bounds.Height } | ConvertTo-Json -Compress
