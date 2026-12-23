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

function Test-NodeReady {
  # A request without Access credentials would create a false 401 every time.
  $client = New-Object Net.Sockets.TcpClient
  try {
    $port = if ($env:AIO_HTTP_PORT) { [int]$env:AIO_HTTP_PORT } else { 47831 }
    return $client.ConnectAsync('127.0.0.1', $port).Wait(2000) -and $client.Connected
  } catch { return $false } finally { $client.Dispose() }
}

function Test-TunnelReady {
  try {
    $r = Invoke-WebRequest 'http://127.0.0.1:47833/ready' -UseBasicParsing -TimeoutSec 3
    return $r.StatusCode -eq 200
  } catch { return $false }
}

# Times in seconds. A sleeping PC or a brief network change is not a reason to kill a healthy child.
function Update-PartState([hashtable]$state, [long]$now, [bool]$running, [bool]$ready, [bool]$tunnel) {
  $status = if (-not $running) { 'stopped' } elseif ($ready) { 'ready' } else { 'waiting' }
  $changed = $state.status -ne $status
  if ($changed) { $state.status = $status; $state.since = $now }
  if ($status -eq 'ready') {
    $state.retry = 0
    if ($now - $state.since -ge 60) { $state.delay = 5 }
  } elseif ($status -eq 'stopped' -or ($tunnel -and $now - $state.since -ge 90)) {
    if (-not $state.retry) { $state.retry = $now + $state.delay }
  }
  $restart = $state.retry -gt 0 -and $now -ge $state.retry
  if ($restart) {
    $state.retry = 0
    $state.delay = [Math]::Min(120, 2 * $state.delay)
    $state.since = $now
  }
  return @{ changed = $changed; restart = $restart }
}

try {
  Write-Host 'AIO cho ChatGPT và Gemini đang mở. Giữ cửa sổ này. Đóng cửa sổ là hai bên ngắt khỏi AIO, đường ERP không ảnh hưởng.'
  $states = @{}
  foreach ($name in 'AIO', 'Cloudflare') {
    $states[$name] = @{ delay = 5; retry = 0; check = 0 }
  }
  while ($true) {
    foreach ($name in 'AIO', 'Cloudflare') {
      $state = $states[$name]
      $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
      $p = $children[$name]
      $running = $p -and -not $p.HasExited
      if ($running -and $now -lt $state.check) { continue }
      $tunnel = $name -eq 'Cloudflare'
      $ready = $false
      if ($running) {
        $ready = if ($tunnel) { Test-TunnelReady } else { Test-NodeReady }
        $state.check = $now + 15
      }
      $action = Update-PartState $state $now $running $ready $tunnel
      if ($state.retry -and $state.retry -lt $state.check) { $state.check = $state.retry }
      if ($p -and $action.changed) {
        if ($ready) {
          if ($tunnel) { Write-Host "Đã nối tới Cloudflare. Địa chỉ: $($public.dia_chi)" -ForegroundColor Green }
          else { Write-Host 'Node đã mở cổng AIO trên máy.' -ForegroundColor Green }
        } elseif (-not $running) {
          Write-Host "$name vừa dừng, thử lại sau $($state.delay) giây." -ForegroundColor Yellow
        } else { Write-Host "$name chưa sẵn sàng, đang kiểm tra lại." -ForegroundColor Yellow }
      }
      if ($state.started -and -not $action.restart) { continue }
      $state.started = $true
      try {
        if ($running) {
          if (-not $tunnel) { continue }
          Write-Host 'Tunnel mất kết nối lâu, đang mở lại đường AIO.' -ForegroundColor Yellow
          $p.Kill()
          if (-not $p.WaitForExit(5000)) { continue }
        }
        $children[$name] = Start-Part $name
        [void]$children[$name].Handle
        if ($p) { $p.Dispose() }
        $state.status = 'starting'
        $state.check = 0
        $state.retry = 0
      } catch {
        Write-Host "Chưa mở lại được $name." -ForegroundColor Yellow
        $state.retry = $now + $state.delay
      }
    }
    Start-Sleep 2
  }
} finally {
  foreach ($p in $children.Values) { if ($p -and -not $p.HasExited) { try { $p.Kill() } catch { } } }
}
