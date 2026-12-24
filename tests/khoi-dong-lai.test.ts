import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("restart selects only AIO processes in safe stop order", { skip: process.platform !== "win32" }, () => {
  const code = String.raw`
    $ErrorActionPreference = 'Stop'
    . .\tools\khoi-dong-lai.ps1
    $root = "X:\AIO ' & (test)"
    function Proc($id, $parent, $name, $line, $created = 10) {
      [pscustomobject]@{ ProcessId=$id; ParentProcessId=$parent; Name="$name.exe"; CommandLine=$line; CreationDate=$created }
    }
    function Port($id, $port) { [pscustomobject]@{ OwningProcess=$id; LocalPort=$port } }
    $remote = 'powershell -NoProfile -ExecutionPolicy Bypass -File "' + $root + '\tools\tu-xa.ps1"'
    $tunnel = '"X:\Program Files\cloudflared.exe" tunnel --config "' + $root + '\data\tu-xa.yml" --no-autoupdate run'
    $http = '"X:\Program Files\node.exe" src\main.ts http'
    $dash = 'node src/main.ts dashboard'
    $rows = @(
      Proc 1 0 WindowsTerminal 'WindowsTerminal.exe'
      Proc 2 1 cmd 'cmd /d /c .\AIO-TuXa.cmd'
      Proc 3 2 powershell $remote
      Proc 4 3 node $http
      Proc 5 3 cloudflared $tunnel
      Proc 6 1 cmd 'cmd /d /c .\AIO.cmd --background'
      Proc 7 6 node $dash
      Proc 8 99 node $http
      Proc 9 99 cloudflared $tunnel
      Proc 10 99 node $dash
      Proc 11 3 node 'node src\main.ts stdio'
      Proc 12 3 node 'node src\jobs\runner.ts'
      Proc 13 12 cmd 'cmd /d /c .\AIO.cmd --background'
      Proc 14 13 node $dash
      Proc 15 12 cloudflared $tunnel
      Proc 16 1 services 'services.exe'
      Proc 17 16 cloudflared $tunnel
      Proc 18 3 cloudflared 'cloudflared tunnel --config X:\erp.yml run'
      Proc 19 1 cmd 'cmd /d /c .\AIO-TuXa.cmd'
      Proc 20 19 powershell ($remote.Replace($root, "$root-other"))
      Proc 21 20 node $http
      Proc 22 20 cloudflared ($tunnel.Replace($root, "$root-other"))
      Proc 23 99 node $http
      Proc 24 1 cmd 'cmd /d /c .\AIO.cmd --background' 11
      Proc 25 24 node $dash
      Proc 26 3 node $http 9
      Proc 27 1 cmd ('cmd /c ""' + $root + '\AIO.cmd""')
      Proc 28 27 node 'node src\main.ts dashboard'
      Proc 29 1 cmd ('cmd /c ""' + $root + '\AIO-TuXa.cmd""')
      Proc 30 1 cmd 'cmd /c "X:\other\AIO.cmd"'
      Proc 31 30 node $dash
      Proc 32 1 node 'node X:\other\src\main.ts dashboard'
      Proc 33 1 powershell ('powershell -Command echo ' + $remote)
      Proc 34 1 cmd 'cmd /c .\AIO.cmd --background'
      Proc 35 34 node $dash
    )
    $listeners = @(
      foreach ($id in 8,11,21) { Port $id 47831 }
      foreach ($id in 7,10,14,25,28,31,32) { Port $id 47832 }
      Port 18 47833
    )
    $ids = @(Select-AioStopTarget $rows $listeners $root | ForEach-Object ProcessId)
    if (($ids -join ',') -notmatch '^3,(6,27|27,6),') { throw "unsafe order $ids" }
    if (($ids[-2..-1] | Sort-Object) -join ',' -ne '2,29') { throw "shell order $ids" }
    if (($ids | Sort-Object) -join ',' -ne '2,3,4,5,6,7,8,9,10,25,27,28,29') { throw "wrong targets $ids" }
    if (@(Select-AioStopTarget @() @() $root).Count) { throw 'empty input' }

    $fake = [pscustomobject]@{ Handle=1; HasExited=$false; Killed=$false }
    $fake | Add-Member ScriptMethod Kill { $this.Killed = $true }
    $fake | Add-Member ScriptMethod Dispose {}
    $fake | Add-Member ScriptMethod WaitForExit { return $true }
    function Open-AioProcess { $fake }
    function Get-CimInstance { $current }
    $clock = @{ ElapsedMilliseconds=15000 }
    $current = Proc 3 2 powershell $remote 11
    Stop-AioTarget $rows[2] $clock
    if ($fake.Killed) { throw 'reused PID' }
    $current = $rows[2]
    Stop-AioTarget $rows[2] $clock
    if (!$fake.Killed) { throw 'missed original PID' }

    function Get-AioListener { Port 18 47833 }
    function Test-AioMutex { $true }
    try { Wait-AioRelease $clock; throw 'timeout missing' }
    catch {
      if ($_.Exception.Message -notlike '*47833*PID 18*mutex Local\AIO-TuXa*') { throw }
    }
    function Get-AioListener {}
    function Test-AioMutex { $false }
    Wait-AioRelease $clock
  `;
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", code],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
});
