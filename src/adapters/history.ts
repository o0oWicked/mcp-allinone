/**
 * What changed in a git repository inside a workspace: the commits that touched a path, or the text of
 * one change. Read only, takes no lock, and shows nothing a file read of the same path would refuse.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { AioError } from "../core/errors.ts";
import { maskSecrets } from "../core/text.ts";
import { iso } from "../core/time.ts";
import type { Coverage, Ctx } from "../core/types.ts";
import { closed, findWorkspace, locate } from "./files.ts";
import { openGit } from "./git.ts";

const MAX_COMMITS = 100;
const MAX_FILES = 200;
const MAX_TEXT = 100 * 1024;
const MAX_PATCH = 4 * 1024 * 1024;
const TIME_MS = 15_000;
const COMMIT = /^[0-9a-f]{7,40}$/i;

export interface GitInput {
  workspace: string; path?: string;
  /** A commit to read, or the later end when `from` is given. "dang_sua" is what is not committed yet. */
  commit?: string; from?: string; since?: string; query?: string; limit?: number; from_line?: number;
}
export interface Commit { commit: string; at: string; subject: string; files?: number }
export interface ChangedPath { path: string; status: string; added: number | null; removed: number | null }
export interface GitResult extends Coverage {
  repo: string; branch?: string; commits?: Commit[]; uncommitted?: number;
  commit?: Commit; files?: ChangedPath[]; text?: string; total_lines?: number; next_line?: number;
}

const STATUS: Record<string, string> = { A: "thêm", M: "sửa", D: "xóa", T: "đổi loại", U: "đang xung đột" };

export function gitChanges(ctx: Ctx, input: GitInput): GitResult {
  const ws = findWorkspace(ctx, input.workspace);
  const { root, real, segments } = locate(ws, input.path ?? "");
  // The nearest repository at or above the path, never above the workspace: a folder can hold several.
  let depth = statSync(real).isDirectory() ? segments.length : segments.length - 1;
  while (depth >= 0 && !existsSync(join(root, ...segments.slice(0, depth), ".git"))) depth--;
  if (depth < 0) throw new AioError("NOT_FOUND", "Chỗ này không có lịch sử git. Dùng workspace_inspect với since để xem file đổi gần đây.");
  const base = segments.slice(0, depth);
  const repo = join(root, ...base);
  // A .git file can point to a repository elsewhere on the machine.
  const store = join(repo, ".git");
  const foreign = statSync(store).isFile() || realpathSync.native(store) !== store;
  // Either file makes git read commits or contents kept in another repository.
  const borrows = existsSync(join(store, "commondir")) || existsSync(join(store, "objects", "info", "alternates"));
  if (foreign || borrows) throw new AioError("FORBIDDEN", "Lịch sử git ở đây trỏ ra ngoài thư mục, không đọc.");
  const inside = segments.slice(depth).join("/");
  const git = openGit(repo, TIME_MS, true);
  if ("fail" in git) throw new AioError("INVALID", git.fail);
  const run = (...args: string[]): string => {
    const r = git.run(["--literal-pathspecs", ...args]);
    if (r.status !== 0) throw new AioError("INVALID", git.why(r));
    return r.stdout;
  };
  for (const c of [input.from, input.commit]) if (c !== undefined && c !== "dang_sua" && !COMMIT.test(c))
    throw new AioError("INVALID", "commit và from là mã commit lấy từ danh sách, hoặc commit là dang_sua.");
  const at = inside ? ["--", inside] : [];
  const omitted_reason: string[] = [];
  let omitted_count = 0;
  const skip = (n: number, why: string) => { if (n > 0) { omitted_count += n; omitted_reason.push(`${why}: ${n}`); } };
  const out: GitResult = { repo: base.join("/") || ".", omitted_count: 0, omitted_reason };

  const parse = (text: string): Commit[] => text.split("\x1e").filter((s) => s.trim()).map((record) => {
    const [commit, when, subject] = record.trim().split("\0");
    return { commit: commit!.slice(0, 12), at: iso(Date.parse(when!)), subject: maskSecrets(subject ?? "").slice(0, 300) };
  });
  const FORMAT = "--format=%x1e%H%x00%cI%x00%s";

  if (input.commit === undefined && input.from === undefined) {
    const limit = Math.min(MAX_COMMITS, Math.max(1, Math.trunc(input.limit ?? 30)));
    if (input.since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.since)) throw new AioError("INVALID", "since là một ngày, dạng YYYY-MM-DD.");
    out.branch = run("branch", "--show-current").trim();
    const found = git.run(["--literal-pathspecs", "log", `-n${limit + 1}`, "--no-show-signature", FORMAT,
      ...(input.since ? [`--since=${input.since}T00:00:00+07:00`] : []),
      ...(input.query ? ["-i", "--fixed-strings", `--grep=${input.query}`] : []), ...at]);
    out.commits = found.status === 0 ? parse(found.stdout) : [];
    if (out.commits.length > limit) { out.commits.length = limit; skip(1, "Còn commit cũ hơn, tăng limit hoặc dùng since"); }
    const dirty = run("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal", "--ignore-submodules=all", ...at).split("\0").filter(Boolean);
    out.uncommitted = dirty.filter((l) => !closed(ws, root, [...base, ...l.slice(3).split("/").filter(Boolean)])).length;
    out.next = `Gọi lại với commit để xem nội dung đổi${out.uncommitted ? ", hoặc commit dang_sua để xem phần chưa commit" : ""}.`;
    return { ...out, omitted_count };
  }

  const FLAGS = ["--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--ignore-submodules=all"];
  const EMPTY = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  let range: string[];
  if (input.commit === "dang_sua" && !input.from) range = ["HEAD"];
  else {
    const to = input.commit === undefined || input.commit === "dang_sua" ? "HEAD" : input.commit;
    for (const c of [to, input.from]) if (c && git.run(["rev-parse", "--verify", "--quiet", `${c}^{commit}`]).status !== 0)
      throw new AioError("NOT_FOUND", `Không có commit "${c}" trong repo này. Gọi không kèm commit để xem danh sách.`);
    const parent = git.run(["rev-parse", "--verify", "--quiet", `${to}^`]);
    range = [input.from ?? (parent.status === 0 ? parent.stdout.trim() : EMPTY), to];
    out.commit = parse(run("log", "-1", "--no-show-signature", FORMAT, to))[0]!;
  }
  const status = run("diff", ...FLAGS, "--raw", "--no-abbrev", "-z", ...range, ...at).split("\0").filter(Boolean);
  const counts = new Map(run("diff", ...FLAGS, "--numstat", "-z", ...range, ...at).split("\0").filter(Boolean).map((l) => {
    const [added, removed, ...path] = l.split("\t");
    return [path.join("\t"), [added, removed]] as const;
  }));
  const all: (ChangedPath & { from: string; to: string })[] = [];
  for (let i = 0; i + 1 < status.length; i += 2) {
    const path = status[i + 1]!;
    const [added, removed] = counts.get(path) ?? [];
    const number = (s: string | undefined) => (s === undefined || s === "-" ? null : Number(s));
    // ":mode mode blob blob M"
    const [, , from = "", to = "", kind = ""] = status[i]!.split(" ");
    all.push({ path, from, to, status: STATUS[kind[0]!] ?? kind, added: number(added), removed: number(removed) });
  }
  const shut = new Set(all.filter((f) => closed(ws, root, [...base, ...f.path.split("/")])));
  // Git reads a path as everything below it too, and a file moved into a closed place is removed here with its whole text.
  const above = (f: ChangedPath) => [...shut].some((s) => s.path.startsWith(`${f.path}/`));
  const moved = (f: { from: string; status: string }) => f.status === STATUS.D && [...shut].some((s) => s.to === f.from);
  const seen = all.filter((f) => {
    const path = [...base, ...f.path.split("/")];
    if (shut.has(f) || above(f) || moved(f)) return false;
    if (input.commit !== "dang_sua") return true;
    // Uncommitted text comes from the disk, so it goes through the same walls as a read.
    try { locate(ws, path.join("/")); return true; } catch (e) { return e instanceof AioError && e.code === "NOT_FOUND"; }
  });
  skip(all.length - seen.length, "File bí mật hoặc người dùng giấu");
  const shown = seen.slice(0, MAX_FILES);
  skip(seen.length - shown.length, "Quá nhiều file, thu hẹp path");
  out.files = shown.map(({ from: _, to: __, ...f }) => ({ ...f, path: [...base, f.path].join("/") }));

  // Only the files that passed are named to git, so nothing else can be in the text.
  let text = "";
  for (let i = 0; i < shown.length; i += 50)
    text += run("diff", ...FLAGS, "--unified=3", ...range, "--", ...shown.slice(i, i + 50).map((f) => f.path));
  if (text.length > MAX_PATCH) {
    text = text.slice(0, MAX_PATCH);
    skip(1, "Nội dung đổi quá dài, phần cuối bị cắt, thu hẹp path");
  }
  const lines = maskSecrets(text).split("\n");
  if (lines.at(-1) === "") lines.pop();
  out.total_lines = lines.length;
  let budget = MAX_TEXT;
  let next = Math.max(1, Math.trunc(input.from_line ?? 1));
  const page: string[] = [];
  for (; next <= lines.length; next++) {
    const line = lines[next - 1]!.length > 2000 ? `${lines[next - 1]!.slice(0, 2000)}…` : lines[next - 1]!;
    budget -= Buffer.byteLength(line) + 1;
    if (budget < 0) break;
    page.push(line);
  }
  out.text = page.join("\n");
  if (next <= lines.length) { out.next_line = next; skip(lines.length - next + 1, "Dòng còn lại, đọc tiếp bằng from_line"); }
  return { ...out, omitted_count };
}
