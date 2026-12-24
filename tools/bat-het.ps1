param(
    [string]$MutexName = 'Local\AIO-TuXa',
    [switch]$DashboardError
)

$ErrorActionPreference = 'Stop'
if ($DashboardError) {
    $null = (New-Object -ComObject WScript.Shell).Popup(
        'Không mở được trang điều khiển. Hãy chạy AIO.cmd để xem lỗi.', 0, 'AIO', 16)
    exit 1
}

$root = Split-Path -Parent $PSScriptRoot
$mutex = $null
if ([Threading.Mutex]::TryOpenExisting($MutexName, [ref]$mutex)) {
    $mutex.Dispose()
    Write-Host 'Đường từ xa đang chạy.'
} else {
    $configured = Test-Path -LiteralPath (Join-Path $root 'data\tu-xa.json') -PathType Leaf
    $style = if ($configured) { 'Hidden' } else { 'Normal' }
    Start-Process -FilePath $env:ComSpec -WorkingDirectory $root -ArgumentList '/d /c .\AIO-TuXa.cmd' -WindowStyle $style
    if ($configured) { Write-Host 'Đã khởi động đường từ xa ở chế độ ngầm.' }
    else { Write-Host 'Đã mở cửa sổ thiết lập đường từ xa.' }
}

Start-Process -FilePath $env:ComSpec -WorkingDirectory $root -ArgumentList '/d /c .\AIO.cmd --background' -WindowStyle Hidden
Write-Host 'Đã gửi yêu cầu mở trang điều khiển.'
