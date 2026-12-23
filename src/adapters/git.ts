/**
 * Read-only look at a git repository. The path comes from stored data, so the repository's own
 * config is treated as hostile: nothing it names (hooks, fsmonitor, filters, gpg) may run.
 */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export interface RepoState {
  ok: boolean; branch?: string; last_commit_at?: string; last_subject?: string; dirty_files?: number; why?: string;
}

const SAFE = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never"];

function gitEnv(): NodeJS.ProcessEnv {
  // Inherited GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_* and friends would point git somewhere else.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" };
}

interface Ran { status: number | null; stdout: string; stderr: string; timedOut: boolean; missing: boolean }
export interface Git {
  /** Runs one read-only git command, with every filter the repository defines switched off. */
  run: (args: string[]) => Ran;
  why: (r: Ran) => string;
}

/**
 * `timeoutMs` covers all git commands for this repository together. `own`: the repository is exactly the
 * .git folder here and its files are here, whatever core.worktree in its config says.
 */
export function openGit(path: string, timeoutMs: number, own = false): Git | { fail: string } {
  if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory())
    return { fail: "Đường dẫn không phải một thư mục đang có." };
  const end = performance.now() + timeoutMs;
  const env = gitEnv();
  const off: string[] = [];
  const run = (args: string[]): Ran => {
    const left = Math.floor(end - performance.now());
    if (left <= 0) return { status: null, stdout: "", stderr: "", timedOut: true, missing: false };
    // cwd is Node's own folder: Windows looks in the working directory first, so a git.exe
    // planted inside the repository must never be in it.
    const r = spawnSync("git", [...SAFE, "-C", path, ...(own ? [`--git-dir=${join(path, ".git")}`, `--work-tree=${path}`] : []), ...off, ...args], {
      cwd: dirname(process.execPath), env, encoding: "utf8", timeout: left, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    });
    const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
    return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: code === "ETIMEDOUT", missing: code === "ENOENT" };
  };
  const why = (r: Ran): string =>
    r.missing ? "Máy không có lệnh git."
    : r.timedOut ? "git chạy quá lâu, đã dừng."
    : /not a git repository/i.test(r.stderr) ? "Thư mục này không phải repo git."
    : /dubious ownership/i.test(r.stderr) ? "git từ chối đọc vì thư mục thuộc người dùng khác."
    : "git báo lỗi khi đọc repo.";

  // A repo-local clean filter would run during `status`, so blank out every one the repo defines.
  const cfg = run(["config", "--show-scope", "--name-only", "--includes", "--get-regexp", "^filter\\."]);
  if (cfg.status !== 0 && cfg.status !== 1) return { fail: why(cfg) };
  const filters = new Set<string>();
  for (const line of cfg.stdout.split("\n")) {
    const m = /^(local|worktree)\tfilter\.(.+)\.[^.]+$/.exec(line.trim());
    if (m) filters.add(m[2]!);
  }
  if ([...filters].some((f) => f.includes("="))) return { fail: "Repo có cấu hình bộ lọc lạ, không đọc." };
  off.push(...[...filters].flatMap((f) =>
    ["clean=", "smudge=", "process=", "required=false"].flatMap((k) => ["-c", `filter.${f}.${k}`])));
  return { run, why };
}

export function observeRepo(path: string, timeoutMs = 5000): RepoState {
  const fail = (why: string): RepoState => ({ ok: false, why });
  try {
    const git = openGit(path, timeoutMs);
    if ("fail" in git) return fail(git.fail);
    const { run, why } = git;

    const status = run(["status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=all"]);
    if (status.status !== 0) return fail(why(status));
    const lines = status.stdout.split("\n").filter(Boolean);
    const head = (key: string) => lines.find((l) => l.startsWith(`# ${key} `))?.slice(key.length + 3).trim();
    const out: RepoState = { ok: true, dirty_files: lines.filter((l) => !l.startsWith("#")).length };
    const branch = head("branch.head");
    if (branch) out.branch = branch;
    if (head("branch.oid") === "(initial)") return { ...out, why: "Repo chưa có commit nào." };

    const log = run(["log", "-1", "--no-show-signature", "--format=%cI%x00%s"]);
    if (log.status !== 0) return fail(why(log));
    const [at, subject] = log.stdout.replace(/\r?\n$/, "").split("\0");
    const ms = Date.parse(at ?? "");
    if (!Number.isNaN(ms)) out.last_commit_at = new Date(ms).toISOString();
    if (subject !== undefined) out.last_subject = subject.slice(0, 200);
    return out;
  } catch {
    return fail("Không đọc được repo.");
  }
}
