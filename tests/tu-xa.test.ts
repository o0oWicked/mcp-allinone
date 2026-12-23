import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("PowerShell parses the remote launcher and only its isolated state function runs", { skip: process.platform !== "win32" }, () => {
  const code = `
    $ErrorActionPreference = 'Stop'
    $errors = $null
    $tree = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'tools/tu-xa.ps1').Path, [ref]$null, [ref]$errors)
    if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
    $fn = $tree.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Update-PartState' }, $false)
    if (-not $fn) { throw 'Missing state function' }
    . ([scriptblock]::Create($fn.Extent.Text))
    $a = @{ delay = 5; retry = 0 }
    $b = @{ delay = 5; retry = 0 }
    if (-not (Update-PartState $a 0 $true $true $true).changed) { throw 'initial' }
    if ((Update-PartState $a 15 $true $true $true).changed) { throw 'duplicate' }
    if (-not (Update-PartState $a 30 $true $false $true).changed) { throw 'offline' }
    if ((Update-PartState $a 120 $true $false $true).restart -or $a.retry -ne 125) { throw 'grace' }
    if (-not (Update-PartState $a 125 $true $false $true).restart) { throw 'retry' }
    if ((Update-PartState $a 215 $true $false $true).restart -or $a.retry -ne 225) { throw 'backoff' }
    if ((Update-PartState $a 224 $true $true $true).restart -or $a.retry) { throw 'recovered' }
    $null = Update-PartState $a 300 $true $true $true
    if ($a.delay -ne 5) { throw 'reset' }
    $null = Update-PartState $b 0 $true $false $false
    if ((Update-PartState $b 500 $true $false $false).restart -or $b.retry) { throw 'live node' }
    $null = Update-PartState $b 510 $false $false $false
    if (-not (Update-PartState $b 515 $false $false $false).restart) { throw 'dead node' }
    if ($a.delay -ne 5 -or $b.delay -ne 10) { throw 'separate delays' }
  `;
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", code],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  assert.equal(run.status, 0, run.stderr);
});
