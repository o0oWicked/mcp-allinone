# Runs AIO for ChatGPT and Gemini: the HTTP server on this machine and its own Cloudflare tunnel, in one window.
# It never installs, stops or changes the Cloudflared service, which carries the ERP connection.
param(
  [switch]$CaiLai,
  [string]$Cloudflared = 'C:\Program Files (x86)\cloudflared\cloudflared.exe',
  [string]$SettingsFile
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
if (-not $SettingsFile) { $SettingsFile = Join-Path $root 'data\tu-xa.json' }

$public = [IO.File]::ReadAllText((Join-Path $root 'config\tu-xa.json')) | ConvertFrom-Json

if ($CaiLai -or -not (Test-Path $SettingsFile)) {
  Write-Host 'Cài lần đầu. Khóa được Windows mã hóa theo tài khoản của anh và chỉ lưu trên máy này.'
  $login = ''
  while ($login -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { $login = (Read-Host 'Gõ email anh dùng để đăng nhập Cloudflare (chữ thường)').Trim() }
  while ($true) {
    # Hidden input: pasting here must not leave the token on the screen.
    $typed = Read-Host 'Bấm nút chép ở lệnh có chữ "cloudflared" trên trang tunnel AIO, rồi bấm Enter ở đây (không cần dán)' -AsSecureString
    # Cloudflare shows the token inside an install command. Only the token is taken; the command is never run.
    $found = [regex]::Match((New-Object Net.NetworkCredential '', $typed).Password + ' ' + (Get-Clipboard -Raw), 'eyJ[A-Za-z0-9_\-+/=]{60,}')
    if ($found.Success) { break }
    Write-Host 'Chưa thấy khóa trong phần vừa chép. Anh chép lại giúp em.' -ForegroundColor Yellow
  }
  Set-Clipboard -Value ' '
  $json = [ordered]@{ login = $login; token = (ConvertTo-SecureString $found.Value -AsPlainText -Force | ConvertFrom-SecureString) } | ConvertTo-Json
  [IO.File]::WriteAllText($SettingsFile, $json, (New-Object Text.UTF8Encoding $false))
  $found = $null
  Write-Host 'Đã lưu.' -ForegroundColor Green
}

# Two windows would fight over the same ports.
$only = New-Object Threading.Mutex $false, 'Local\AIO-TuXa'
try { $mine = $only.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) { Write-Host 'AIO từ xa đang mở ở một cửa sổ khác rồi.' -ForegroundColor Yellow; exit 0 }

$saved = [IO.File]::ReadAllText($SettingsFile) | ConvertFrom-Json
$node = (Get-Command node).Source
$children = @{}

function Start-Part([string]$name) {
  # Each part gets only the settings it needs.
  foreach ($key in 'AIO_HTTP_TOKEN', 'AIO_ACCESS_TEAM', 'AIO_ACCESS_AUD', 'AIO_ACCESS_EMAIL', 'TUNNEL_TOKEN') { Remove-Item "Env:$key" -ErrorAction SilentlyContinue }
  try {
    if ($name -eq 'AIO') {
      $env:AIO_ACCESS_TEAM = $public.team; $env:AIO_ACCESS_AUD = $public.aud; $env:AIO_ACCESS_EMAIL = $saved.login
      return Start-Process $node -ArgumentList 'src\main.ts', 'http' -NoNewWindow -PassThru
    }
    $env:TUNNEL_TOKEN = (New-Object Net.NetworkCredential '', (ConvertTo-SecureString $saved.token)).Password
    # An empty config of its own, so nothing is read from ~/.cloudflared. No auto-update: the ERP service uses the same program.
    $config = Join-Path $root 'data\tu-xa.yml'
    [IO.File]::WriteAllText($config, "{}`n")
    return Start-Process $Cloudflared -NoNewWindow -PassThru -ArgumentList 'tunnel', '--config', "`"$config`"", '--no-autoupdate', '--loglevel', 'warn', '--metrics', '127.0.0.1:47833', 'run'
  } finally {
    foreach ($key in 'AIO_ACCESS_TEAM', 'AIO_ACCESS_AUD', 'AIO_ACCESS_EMAIL', 'TUNNEL_TOKEN') { Remove-Item "Env:$key" -ErrorAction SilentlyContinue }
  }
}

try {
  Write-Host 'AIO cho ChatGPT và Gemini đang mở. Giữ cửa sổ này. Đóng cửa sổ là hai bên ngắt khỏi AIO, đường ERP không ảnh hưởng.'
  $ready = $false; $wait = 5
  while ($true) {
    foreach ($name in 'AIO', 'Cloudflare') {
      $p = $children[$name]
      if ($p -and -not $p.HasExited) { continue }
      if ($p) {
        Write-Host "$name vừa dừng, thử lại sau $wait giây." -ForegroundColor Yellow
        $ready = $false; Start-Sleep $wait; $wait = [Math]::Min($wait * 2, 120)
      }
      $children[$name] = Start-Part $name
      [void]$children[$name].Handle
    }
    if (-not $ready) {
      try {
        $r = Invoke-WebRequest 'http://127.0.0.1:47833/ready' -UseBasicParsing -TimeoutSec 3
        if ($r.StatusCode -eq 200) { $ready = $true; $wait = 5; Write-Host "Đã nối tới Cloudflare. Địa chỉ: $($public.dia_chi)" -ForegroundColor Green }
      } catch { }
    }
    Start-Sleep 2
  }
} finally {
  foreach ($p in $children.Values) { if ($p -and -not $p.HasExited) { try { $p.Kill() } catch { } } }
}
