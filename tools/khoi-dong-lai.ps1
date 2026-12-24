function Select-AioStopTarget($Processes, $Listeners, [string]$Root) {
    $base = [regex]::Escape($Root.Replace('/', '\').TrimEnd('\') + '\')
    $exe = '^\s*(?:"[^"]+"|[^\s"]+)\s+'
    $remote = $exe + '(?:-(?:NoProfile|NonInteractive|ExecutionPolicy\s+\w+)\s+)*-File\s+"?' + $base + 'tools\\tu-xa\.ps1"?(?:\s|$)'
    $config = '(?:^|\s)--config(?:\s+|=)"?' + $base + 'data\\tu-xa\.yml"?(?:\s|$)'
    $cmd = $exe + '(?:\\d\s+)?\\c\s+"{0,2}'
    $relative = '(?:\.\\)?'
    $dashboardCmd = $cmd + '(?:' + $base + '|' + $relative + ')AIO\.cmd"?(?:\s+--background)?\s*"?\s*$'
    $remoteFile = 'AIO-TuXa\.cmd"?\s*"?\s*$'
    $remoteCmd = $cmd + '(?:' + $base + '|' + $relative + ')' + $remoteFile
    $byId = @{}
    foreach ($p in $Processes) { $byId[[int]$p.ProcessId] = $p }

    function Get-LiveParent($child) {
        $parent = $byId[[int]$child.ParentProcessId]
        if ($parent -and $parent.CreationDate -and $parent.CreationDate -le $child.CreationDate) { $parent }
    }
    function Test-ProtectedLineage($item) {
        $seen = @{}
        while ($item) {
            if ($seen[$item.ProcessId] -or $item.Name -eq 'services.exe' -or
                $item.CommandLine -match 'src[\\/]jobs[\\/]runner\.ts(?=["\s]|$)') { return $true }
            $seen[$item.ProcessId] = $true
            $item = Get-LiveParent $item
        }
        return $false
    }
    $watchers = @{}
    $children = @{}
    $dashboardParents = @{}
    $shells = @{}
    foreach ($p in $Processes) {
        if (!$p.CreationDate -or !$p.CommandLine -or $p.Name -notin 'powershell.exe','cmd.exe','node.exe','cloudflared.exe') { continue }
        $line = $p.CommandLine.Replace('/', '\')
        if (Test-ProtectedLineage $p) { continue }
        $parent = Get-LiveParent $p
        $parentLine = ([string]$parent.CommandLine).Replace('/', '\')
        $id = [int]$p.ProcessId
        if ($p.Name -eq 'powershell.exe' -and $line -match $remote) {
            $watchers[$id] = $p
            if ($parent.Name -eq 'cmd.exe' -and $parentLine -match $remoteCmd) {
                $shells[[int]$parent.ProcessId] = $parent
            }
        } elseif ($p.Name -eq 'cmd.exe' -and $line -match ($cmd + $base + $remoteFile)) {
            $shells[$id] = $p
        } elseif ($p.Name -eq 'cloudflared.exe' -and $line -match $config) {
            $children[$id] = $p
        } elseif ($p.Name -eq 'node.exe' -and $line -match ($exe + '"?' + $relative + 'src\\main\.ts"?\s+(http|dashboard)\s*$')) {
            $mode = $Matches[1]
            $ports = @($Listeners | Where-Object OwningProcess -eq $id | Select-Object -ExpandProperty LocalPort)
            if ($mode -eq 'http') {
                if (($parent.Name -eq 'powershell.exe' -and $parentLine -match $remote) -or
                    (!$parent -and $ports -contains 47831)) { $children[$id] = $p }
            } elseif ($ports -contains 47832) {
                if ($parent.Name -eq 'cmd.exe' -and $parentLine -match $dashboardCmd) {
                    # AIO.cmd --background would show an error dialog on forced Node exit.
                    $dashboardParents[[int]$parent.ProcessId] = $parent
                } elseif ($parentLine -match '\\AIO\.cmd(?:["\s]|$)') { continue }
                $children[$id] = $p
            }
        }
    }
    $watchers.Values
    $dashboardParents.Values
    $children.Values
    $shells.Values
}

function Get-AioListener {
    Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in 47831,47832,47833 }
}

function Open-AioProcess($Id) {
    try { [Diagnostics.Process]::GetProcessById($Id) }
    catch [ArgumentException] { return }
}

function Stop-AioTarget($Target, $Clock) {
    $id = $Target.ProcessId
    $proc = Open-AioProcess $id
    if (!$proc) { return }
    try {
        # Pin the process handle across the identity check and termination.
        $null = $proc.Handle
        $current = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
        if (!$current -or $current.CreationDate -ne $Target.CreationDate -or $proc.HasExited) { return }
        $proc.Kill()
        if (!$proc.WaitForExit([Math]::Max(0, [int](15000 - $Clock.ElapsedMilliseconds)))) {
            throw "Chưa dừng được $($Target.Name) (PID $id)."
        }
        "$($Target.Name) ($id)"
    } catch {
        if (!$proc.HasExited) { throw }
    } finally { $proc.Dispose() }
}

function Test-AioMutex {
    $mutex = $null
    if (![Threading.Mutex]::TryOpenExisting('Local\AIO-TuXa', [ref]$mutex)) { return $false }
    $mutex.Dispose()
    return $true
}

function Wait-AioRelease($Clock) {
    do {
        $busy = @(foreach ($listener in Get-AioListener) {
            "cổng $($listener.LocalPort) (PID $($listener.OwningProcess))"
        })
        if (Test-AioMutex) { $busy += 'mutex Local\AIO-TuXa' }
        if (!$busy.Count) { return }
        if ($Clock.ElapsedMilliseconds -ge 15000) { throw "Chưa nhả $($busy -join ', ')." }
        Start-Sleep -Milliseconds 250
    } while ($true)
}

if ($MyInvocation.InvocationName -eq '.') { return }
$ErrorActionPreference = 'Stop'
try {
    $root = Split-Path -Parent $PSScriptRoot
    $processes = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,CommandLine
    $targets = Select-AioStopTarget $processes @(Get-AioListener) $root
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $stopped = @(foreach ($target in $targets) { Stop-AioTarget $target $clock })
    if ($stopped.Count) { Write-Host "Đã dừng $($stopped -join ', ')." }
    Wait-AioRelease $clock
    $messages = & (Join-Path $PSScriptRoot 'bat-het.ps1') 6>&1
    Write-Host ($messages -join ' ')
} catch {
    Write-Host "Không thể khởi động lại AIO. $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
