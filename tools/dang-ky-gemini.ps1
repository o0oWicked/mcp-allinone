# Registers one OAuth client for Gemini on the AIO_MCP Access app and opens the two values in Notepad.
# The values go only to a file on this machine; it is deleted when Notepad is closed.
param([Parameter(Mandatory)][string]$RedirectUri)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
if ($RedirectUri -notmatch '^https://oauth-redirect\.googleusercontent\.com/r/[\w-]+$') { throw 'Địa chỉ trả về phải lấy từ nút Copy redirect URI của Gemini.' }
$root = Split-Path $PSScriptRoot -Parent
$team = ([IO.File]::ReadAllText((Join-Path $root 'config\tu-xa.json')) | ConvertFrom-Json).team
$body = @{ client_name = "aio-gemini-$(Get-Date -Format yyyy-MM-dd-HHmm)"; redirect_uris = @($RedirectUri); grant_types = @('authorization_code', 'refresh_token'); response_types = @('code'); token_endpoint_auth_method = 'client_secret_post' } | ConvertTo-Json
$r = Invoke-RestMethod -Method Post -ContentType 'application/json' -Body $body -Uri "https://$team.cloudflareaccess.com/cdn-cgi/access/oauth/registration"
if (-not $r.client_id -or -not $r.client_secret) { throw 'Cloudflare không trả đủ hai mã.' }
$file = Join-Path $root 'data\gemini-client.txt'
[IO.File]::WriteAllText($file, "Dán vào ô Client ID:`r`n$($r.client_id)`r`n`r`nDán vào ô Client secret:`r`n$($r.client_secret)`r`n`r`nDán xong thì đóng cửa sổ này, file tự xóa.`r`n", (New-Object Text.UTF8Encoding $true))
Write-Host "Đã đăng ký. ID dài $($r.client_id.Length), secret dài $($r.client_secret.Length). Notepad đang mở hai mã."
Start-Process notepad.exe -ArgumentList "`"$file`"" -Wait
Remove-Item $file -ErrorAction SilentlyContinue
Write-Host 'Đã xóa file mã.'
