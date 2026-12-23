import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { containsPath, HEAVY } from "../core/config.ts";
import { environment, finish, load, save, type Job, type Plan } from "../core/jobs.ts";
import { replaceFile } from "../core/replace.ts";

const windows = process.platform === "win32";
const system = (file: string) => join(process.env.SystemRoot!, "System32", file);
const paths = () => (process.env.PATH ?? "").split(delimiter).map(p => p.replace(/^"|"$/g, "")).filter(isAbsolute);

function program(path: string, root: string, local = false) {
  try {
    const real = realpathSync.native(path);
    if (local !== containsPath(root, real) || !statSync(real).isFile()) return;
    return real;
  } catch { return; }
}

export function executable(name: string, plan: Plan) {
  if (!name || isAbsolute(name) || /[:\0\r\n"]/.test(name)) return;
  const local = /[\\/]/.test(name);
  const dirs = local ? [plan.cwd] : paths();
  const suffixes = !windows ? [""] : /\.(exe|cmd|bat)$/i.test(name) ? [""] : [".exe", ".cmd", ".bat"];
  for (const suffix of suffixes) {
    for (const dir of dirs) {
      const found = program(resolve(dir, name + suffix), plan.root, local);
      if (found) return found;
    }
  }
}

function cli(name: "claude" | "codex", root: string): string[] | undefined {
  const home = process.env.USERPROFILE ?? process.env.HOME;
  const dirs = [process.env.npm_config_prefix, process.env.APPDATA && join(process.env.APPDATA, "npm"),
    home && join(home, ".local/bin"), ...paths()].filter((d): d is string => !!d && isAbsolute(d));
  for (const dir of dirs) {
    const pkg = join(dir, "node_modules", name === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code");
    const js = program(join(pkg, name === "codex" ? "bin/codex.js" : "cli.js"), root);
    if (js) return [process.execPath, js];
    for (const path of [join(pkg, "bin", name + ".exe"), join(dir, windows ? name + ".exe" : name)]) {
      const file = program(path, root);
      if (file) return [file];
    }
  }
}

// A single TOML table preserves dots and backslashes in absolute Windows paths.
// No :tmpdir or :slash_tmp write grant, only the job's own temporary folder. data/ stays closed.
export function sandboxConfig(dir: string, temp: string, network: boolean) {
  const rules: Record<string, string> = { ":root": "read", ":workspace_roots": "write",
    [dirname(dirname(dir))]: "deny", [temp]: "write" };
  for (const home of [process.env.USERPROFILE, process.env.HOME]) {
    if (home) for (const name of [".ssh", ".aws", ".codex", ".claude", ".gemini", ".config"])
      rules[join(home, name)] = "deny";
  }
  const fs = Object.entries(rules).map(([k, v]) => JSON.stringify(k) + "=" + JSON.stringify(v)).join(",");
  return ["-c", 'default_permissions="aio"', "-c", "permissions.aio.filesystem={" + fs + "}",
    "-c", "permissions.aio.network.enabled=" + network, "-c", "features.prefer_mxc=true",
    "-c", 'windows.sandbox="elevated"', "-c", "mcp_servers.bravo-sql.enabled=false"];
}

// Runs INSIDE the sandbox. cmd.exe reparses %* in a forwarding batch file. Quote
// for the destination CRT and escape both cmd passes. Expand the command once
// from an environment variable so a literal %PATH% cannot expand in the first pass.
function invoke() {
  const [temp, file, ...args] = process.argv.slice(1);
  const batch = /\.(cmd|bat)$/i.test(file!);
  const env = environment(temp!);
  const escape = (s: string) => s.replace(/[()%!^"<>&| \t]/g, "^$&");
  const quote = (s: string) => '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1") + '"';
  if (batch) {
    env.JOB_BATCH = '"' + file + '" ' + args.map(a => escape(escape(quote(a)))).join(" ");
    if (/[\r\n]/.test(env.JOB_BATCH) || env.JOB_BATCH.length > 8100) throw Error("Đối số quá dài hoặc xuống dòng.");
  }
  const cp = require("node:child_process") as typeof import("node:child_process");
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  // Fail before dispatch if the sandbox cannot use the private temporary directory.
  fs.writeFileSync(path.join(temp!, "started"), "", { flag: "wx" });
  const r = cp.spawnSync(batch ? path.join(process.env.SystemRoot!, "System32", "cmd.exe") : file!,
    batch ? ["/d", "/s", "/v:off", "/c", '"%JOB_BATCH%"'] : args,
    { env, stdio: "inherit", windowsVerbatimArguments: batch, windowsHide: true });
  if (r.error) throw r.error;
  process.exitCode = r.status ?? 1;
}

export function invocation(file: string, args: string[], temp: string) {
  const script = environment.toString() + "\n(" + invoke.toString() + ")()";
  return [process.execPath, "--input-type=commonjs", "-e", script, "--", temp, file, ...args];
}

// Tools that come with the account, not with the settings: they too run outside the sandbox.
const ACCOUNT_TOOLS = ["apps", "plugins", "remote_plugin", "plugin_sharing", "browser_use", "browser_use_external",
  "browser_use_full_cdp_access", "computer_use", "in_app_browser", "in_app_chat", "in_app_local_automation",
  "image_generation", "hooks", "skill_search", "skill_mcp_dependency_install", "tool_suggest", "multi_agent"];

export function workerArgs(worker: "codex" | "claude", cwd: string, report: string, temp: string, network: boolean) {
  // The user's own settings would bring their MCP servers along, and those run outside the sandbox.
  return worker === "codex" ? ["exec", "--ignore-user-config", "--ignore-rules",
    ...ACCOUNT_TOOLS.flatMap(name => ["--disable", name]), "-m", "gpt-6.3-astra", "-c", "model_reasoning_effort=medium",
    "-c", 'windows.sandbox="elevated"', "-c", "sandbox_workspace_write.network_access=" + network,
    // Searching sends words out of the machine, so it follows the same switch.
    "-c", 'web_search="' + (network ? "live" : "disabled") + '"',
    "-c", "sandbox_workspace_write.writable_roots=[" + JSON.stringify(temp) + "]",
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "-s", "workspace-write", "--skip-git-repo-check", "-C", cwd, "-o", report, "-"]
    : ["-p", "--model", "sonnet", "--permission-mode", "acceptEdits", "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}', "--restricted", "--tools", "Read,Glob,Grep,Edit,Write",
      // No sandbox here, so no shell: a test file it wrote would run with all the rights of the user.
      "--disallowedTools", "mcp__*", "WebFetch", "WebSearch", "Bash"];
}

/** Every file with its time and size, or null when the folder is too large to compare. */
function snapshot(root: string) {
  const files = new Map<string, string>();
  function walk(dir: string) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink() || HEAVY.test(e.name) || /^(runs|references|data)$/i.test(e.name)) continue;
      if (files.size > 40_000) return;
      const file = join(dir, e.name);
      if (e.isDirectory()) walk(file);
      else if (e.isFile()) {
        const stat = statSync(file, { throwIfNoEntry: false });
        if (stat) files.set(relative(root, file), stat.mtimeMs + ":" + stat.size);
      }
    }
  }
  walk(root);
  return files.size > 40_000 ? null : files;
}

function compare(job: Job, root: string, before: Map<string, string> | null) {
  const after = before && snapshot(root);
  if (!before || !after) return void (job.note = "Thư mục quá nhiều file nên không liệt kê được file đã đổi.");
  job.changed_files = [...new Set([...before.keys(), ...after.keys()])].filter(p => before.get(p) !== after.get(p)).sort();
  job.old_files = job.changed_files.filter(p => before.has(p));
}

const MAX = 5_000_000;
const HALF = MAX / 2 - 64;

// Stream small jobs straight to disk. For overflow, retain a fixed head and a
// circular tail, publishing snapshots periodically instead of rewriting on every chunk.
export function capture(dir: string) {
  const path = join(dir, "output.txt");
  let size = 0, pos = 0, dirty = false;
  let head: Buffer | undefined;
  const ring = Buffer.alloc(HALF);
  function push(b: Buffer) {
    if (b.length > HALF) b = b.subarray(-HALF);
    const n = b.copy(ring, pos);
    if (n < b.length) b.copy(ring, 0, n);
    pos = (pos + b.length) % HALF;
  }
  function write(b: Buffer) {
    size += b.length;
    if (size <= MAX) return appendFileSync(path, b);
    if (!head) {
      const initial = readFileSync(path);
      head = initial.subarray(0, HALF);
      if (head.length < HALF) head = Buffer.concat([head, b.subarray(0, HALF - head.length)]);
      push(initial);
    }
    push(b);
    dirty = true;
  }
  function flush() {
    if (!head || !dirty) return;
    const marker = Buffer.from("\n[… đã bỏ " + (size - 2 * HALF) + " byte …]\n");
    const temp = join(dir, "output.tmp");
    writeFileSync(temp, Buffer.concat([head, marker, ring.subarray(pos), ring.subarray(0, pos)]));
    replaceFile(temp, path);
    dirty = false;
  }
  return { write, flush, dropped: () => size > MAX ? size - 2 * HALF : 0 };
}

function powershell(code: string) {
  return spawnSync(system("WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", code],
    { encoding: "utf8", timeout: 5000, windowsHide: true });
}

export function birth(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "";
  if (windows) return powershell("(Get-Process -Id " + pid + " -ErrorAction Stop).StartTime.ToFileTimeUtc()").stdout?.trim() ?? "";
  try { return readFileSync("/proc/" + pid + "/stat", "utf8").split(") ").at(-1)!.split(" ")[19] ?? ""; }
  catch { return ""; }
}

// taskkill needs WMI on Windows. If that service is inaccessible, take one
// Toolhelp snapshot and follow only descendants of the verified, pinned root.
// Pin each live child and reject parent/child pairs with inverted creation times.
const descendants = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Children {
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
  public struct Entry {
    public uint size,used,id;
    public IntPtr heap;
    public uint module,threads,parent;
    public int priority;
    public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)] public string name;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags,uint pid);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern bool Process32First(IntPtr h,ref Entry e);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern bool Process32Next(IntPtr h,ref Entry e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static System.Collections.Generic.IEnumerable<Entry> List() {
    var h=CreateToolhelp32Snapshot(2,0);
    if(h==new IntPtr(-1)) throw new InvalidOperationException();
    try {
      var e=new Entry(); e.size=(uint)Marshal.SizeOf(e);
      if(!Process32First(h,ref e)) throw new InvalidOperationException();
      do {yield return e;} while(Process32Next(h,ref e));
    } finally {CloseHandle(h);}
  }
}
'@
$tree=@{}
foreach ($entry in [Children]::List()) { $tree[[int]$entry.parent] += @([int]$entry.id) }
function Stop-JobBranch($parent) {
  foreach ($id in $tree[$parent.Id]) {
    $child=Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($child) {
      $null=$child.Handle
      if (!$child.HasExited -and $child.StartTime -ge $parent.StartTime) { Stop-JobBranch $child }
    }
  }
  if (!$parent.HasExited) { $parent.Kill() }
}
Stop-JobBranch $p
`;

export function killTree(pid: number, stamp: string) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !/^\d+$/.test(stamp)) return false;
  if (windows) {
    // Pin the Process handle while comparing the Windows creation FILETIME and calling taskkill.
    const r = powershell("$ErrorActionPreference='Stop'; $p=Get-Process -Id " + pid + " -ErrorAction Stop; $null=$p.Handle; " +
      "if ($p.StartTime.ToFileTimeUtc() -ne " + stamp + " -or $p.HasExited) {exit 1}; " +
      "& \"$env:SystemRoot\\System32\\taskkill.exe\" /PID " + pid + " /T /F; if ($LASTEXITCODE -eq 0) {exit 0}\n" + descendants);
    return r.status === 0;
  }
  if (birth(pid) !== stamp) return false;
  try { return process.kill(-pid, "SIGKILL"); } catch { return false; }
}

const QUOTA = /usage limit|rate.?limit|quota|too many requests|\b429\b|resource.?exhausted|insufficient.{0,20}(credit|balance)|out of credits|limit (has been )?reached|try again (at|in) /i;
const PREAMBLE = "Chỉ làm việc trong thư mục này. Không commit hoặc push. Chạy kiểm thử nếu chạy được lệnh. Báo cáo bằng tiếng Việt những gì đã thay đổi và đã kiểm tra.\n\n";
const UNTESTED = "Thợ Claude chỉ sửa file, không chạy được lệnh. Chạy kiểm thử bằng command_run.";

async function run(dir: string) {
  const { job, plan } = load(dir);
  if (!plan || job.state !== "dang_chay") return;
  const now = () => Date.parse(job.started_at) + Math.round(performance.now());
  const deadline = plan.minutes * 60_000;
  const log = capture(dir);
  const cancel = (): "da_huy" | "het_gio" | null => existsSync(join(dir, "cancel")) ? "da_huy" : performance.now() >= deadline ? "het_gio" : null;
  const publish = () => save(dir, { job, pid: process.pid });
  publish();
  const heartbeat = setInterval(() => {
    writeFileSync(join(dir, "live"), "");
    log.flush();
  }, 1000);

  async function attempt(cmd: string[], input = "") {
    let tail = "";
    let stop: Job["state"] | null = cancel();
    if (stop) return { code: null, stop, tail };
    const earliest = Date.now();
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd: plan!.cwd, windowsHide: true, detached: !windows,
      env: environment(plan!.temp), stdio: "pipe" });
    const latest = Date.now();
    const collect = (b: Buffer) => { log.write(b); tail = (tail + b.toString()).slice(-4000); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const closed = new Promise<number | null>(done => {
      child.once("error", () => done(null));
      child.once("close", done);
    });
    let stamp = "";
    const started = performance.now();
    const timer = setInterval(() => {
      const reason = cancel();
      if (!child.pid || stop || child.exitCode !== null || child.signalCode !== null) return;
      // Fast commands can exit before a Windows process query even starts.
      if (!stamp && (reason || performance.now() - started >= 500)) {
        const candidate = birth(child.pid);
        // Do not adopt a PID recycled between spawn and our first process query.
        const created = Number(BigInt(candidate || "0") / 10000n) - 11644473600000;
        if (!windows || (created >= earliest && created <= latest)) stamp = candidate;
      }
      if (reason && stamp && killTree(child.pid, stamp)) stop = reason;
    }, 100);
    const code = await closed;
    clearInterval(timer);
    return { code, stop, tail };
  }

  async function command(argv: string[]) {
    const codex = cli("codex", plan!.root);
    if (!codex) return finish(job, now(), "loi", "Không tìm thấy Codex sandbox. Lệnh chưa chạy. Hãy kiểm tra cài đặt Codex.");
    const file = executable(argv[0]!, plan!);
    if (!file) return finish(job, now(), "loi", "Không tìm thấy chương trình trên PATH. Muốn chạy file trong thư mục, dùng đường dẫn tương đối.");
    const temp = plan!.temp;
    const before = snapshot(plan!.cwd);
    const result = await attempt([...codex, "sandbox", ...sandboxConfig(dir, temp, plan!.network), "--", ...invocation(file, argv.slice(1), temp)]);
    job.exit_code = result.code;
    compare(job, plan!.cwd, before);
    if (!result.stop && !existsSync(join(temp, "started")))
      return finish(job, now(), "loi", "Không xác nhận được sandbox đã khởi động. Không chạy lại lệnh bên ngoài sandbox. Kiểm tra đầu ra và cài đặt Codex.");
    finish(job, now(), result.stop ?? (result.code === 0 ? "xong" : "loi"));
  }

  async function work(worker: "codex" | "claude", task: string) {
    const before = snapshot(plan!.cwd);
    const report = join(dir, "report.txt");
    let prompt = PREAMBLE + task;
    for (;;) {
      const bin = cli(worker, plan!.root);
      const result = bin ? await attempt([...bin, ...workerArgs(worker, plan!.cwd, report, plan!.temp, plan!.network)], prompt)
        : { code: null, stop: cancel(), tail: "" };
      job.exit_code = result.code;
      compare(job, plan!.cwd, before);
      if (result.stop) return finish(job, now(), result.stop);
      const text = worker === "codex" ? (existsSync(report) ? readFileSync(report, "utf8").trim() : "") : result.tail.trim();
      if (worker === "codex" && text) log.write(Buffer.from("\n" + text + "\n"));
      if (result.code === 0 && text) return finish(job, now(), "xong", worker === "claude" ? UNTESTED : undefined);
      const quota = QUOTA.test(result.tail);
      if (worker === "claude") return finish(job, now(), quota ? "het_han_muc" : "loi",
        quota ? "Claude đã hết hạn mức." : "Claude không chạy được hoặc không trả báo cáo. Kiểm tra cài đặt và đăng nhập.");
      job.note = (quota ? "Codex hết hạn mức." : "Codex không khả dụng hoặc chưa hoàn thành.") + " Chuyển sang Claude.";
      publish();
      prompt += "\n\nTiếp tục việc Codex đã làm. Đọc lại và giữ những thay đổi đúng. Các file đã thay đổi:\n" +
        JSON.stringify(job.changed_files) + (text ? "\nBáo cáo trước:\n" + text : "");
      worker = "claude";
    }
  }

  try {
    if (realpathSync.native(plan.cwd) !== plan.cwd) throw Error();
    if (plan.argv) await command(plan.argv);
    else await work(plan.worker!, plan.task!);
  } catch {
    finish(job, now(), "loi", "Không chạy được tác vụ. Kiểm tra thư mục, chương trình và quyền truy cập.");
  } finally {
    clearInterval(heartbeat);
    // Only ever the folder made for this job. Something in it can still be open for a moment.
    if (/^aio-job-/.test(basename(plan.temp))) try { rmSync(plan.temp, { recursive: true, force: true, maxRetries: 5 }); } catch { /* left for Windows to clean */ }
    log.flush();
    if (log.dropped()) job.note = [job.note, "Đã bỏ " + log.dropped() + " byte ở giữa đầu ra."].filter(Boolean).join(" ");
    publish();
  }
}

if (import.meta.main) await run(process.argv[2]!);
