import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { removeTestDir } from "./helpers.ts";

test("combined launcher selects remote visibility and skips a live mutex", { skip: process.platform !== "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "bat het ' & "));
  try {
    mkdirSync(join(root, "tools"));
    copyFileSync("tools/bat-het.ps1", join(root, "tools/bat-het.ps1"));
    writeFileSync(join(root, "AIO.cmd"), "@echo dashboard %1>>calls.txt\r\n");
    writeFileSync(join(root, "AIO-TuXa.cmd"), "@echo remote>>calls.txt\r\n");
    const code = String.raw`
      $ErrorActionPreference = 'Stop'
      $scriptPath = (Resolve-Path -LiteralPath '.\tools\bat-het.ps1').Path
      $errors = $null
      $null = [Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$null, [ref]$errors)
      if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
      function Start-Process($FilePath, $WorkingDirectory, $ArgumentList, $WindowStyle) {
        if ($WorkingDirectory -ne $PWD.Path) { throw 'Unexpected working directory' }
        Add-Content calls.txt $WindowStyle
        $PSBoundParameters['WindowStyle'] = 'Hidden'
        Microsoft.PowerShell.Management\Start-Process @PSBoundParameters -Wait
      }
      $name = 'Local\AIO-test-' + [guid]::NewGuid()
      function Check-Launch($expected) {
        Set-Content calls.txt 'start'
        & $scriptPath -MutexName $name
        $actual = (Get-Content calls.txt) -join ','
        if ($actual -ne "start,$expected") { throw $actual }
      }
      Check-Launch 'Normal,remote,Hidden,dashboard --background'
      $null = New-Item -ItemType Directory data
      Set-Content data\tu-xa.json '{}'
      Check-Launch 'Hidden,remote,Hidden,dashboard --background'
      $held = [Threading.Mutex]::new($true, $name)
      try { Check-Launch 'Hidden,dashboard --background' }
      finally { $held.ReleaseMutex(); $held.Dispose() }
    `;
    const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", code],
      { cwd: root, encoding: "utf8", windowsHide: true, timeout: 20_000 });
    assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  } finally {
    await removeTestDir(root);
  }
});
