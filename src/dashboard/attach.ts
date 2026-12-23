/**
 * Puts AIO into a folder's Claude Code and Codex settings, and takes it out again. Only AIO's own
 * entries are touched; a file that cannot be fully understood is left alone and reported.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { badRoot, erpReasons, realFolder } from "../core/config.ts";
import { AioError } from "../core/errors.ts";
import { replaceFile } from "../core/replace.ts";

export const MAIN = join(import.meta.dirname, "..", "main.ts").replaceAll("\\", "/");
const EVENTS = ["SessionStart", "UserPromptSubmit", "Stop"];
const MARKER = "# AIO (local only)";
/** Seconds. Normally 0.3; on a busy machine 4 was not enough and the user's own words were lost. */
const HOOK_TIMEOUT = 15;

export type App = "claude" | "codex";
export type Action = "gan" | "go";
export type ClaudeRunner = (args: string[], cwd: string) => Promise<{ code: number; out: string }>;
export interface AttachEnv { userHome: string; claude: ClaudeRunner | null; backupDir: string; now: () => number }

/** co = AIO's own entry, khac = an `aio` entry that is not ours, khong_ro = the file cannot be read safely. */
export type Entry = "co" | "khong" | "khac" | "khong_ro";
export type Hooks = "du" | "thieu" | "khong" | "khong_ro";
/** Why attaching (`gan`) or detaching (`go`) is not offered here at all, or null. */
export interface Refusal { gan: string | null; go: string | null }
export interface Status {
  exists: boolean;
  /** `qua`: the server entry belongs to this repository above the folder, not to the folder itself. */
  claude: { mcp: Entry; qua?: string; hooks: Hooks };
  codex: { mcp: Entry; hooks: Hooks };
  problems: string[];
  refuse: Refusal;
}

const slashes = (p: string) => p.replace(/\\+/g, "/").replace(/\/+$/, "");
const same = (a: string, b: string) => slashes(resolve(a)).toLowerCase() === slashes(resolve(b)).toLowerCase();
const mentionsMain = (s: string) => slashes(s.replace(/\\+/g, "/")).toLowerCase().includes(MAIN.toLowerCase());
const hookCommand = (client: string, event: string) => `node "${MAIN}" hook --client ${client} --event ${event}`;
const ownHook = (h: unknown): boolean => {
  const c = (h as { command?: unknown } | null)?.command;
  return typeof c === "string" && mentionsMain(c) && /\shook\s+--client\s/.test(c);
};

/** Reasons a folder needs the typed confirmation. */
export function sensitive(paths: string[], khachHang: boolean): string[] {
  const reasons = erpReasons(paths);
  if (khachHang) reasons.push("thư mục mang nhãn khach_hang");
  return reasons;
}

function refusal(real: string): Refusal {
  const bad = badRoot(real);
  if (bad) {
    const why = `Không gắn hay gỡ AIO ở đây: thư mục ${bad}.`;
    return { gan: why, go: why };
  }
  const live = real.toLowerCase().includes("mcp_projectos");
  return { gan: live ? "Không gắn AIO vào đây: thư mục thuộc MCP_ProjectOS, hệ thống đang chạy chính thức. Chỉ gỡ được." : null, go: null };
}

/** The first part of the way from `folder` to `path` that is a link: writing there would change something elsewhere. */
function linkProblem(folder: string, path: string): string | null {
  let at = folder;
  for (const part of relative(folder, path).split(sep)) {
    at = join(at, part);
    try {
      if (lstatSync(at).isSymbolicLink()) return `${at} là liên kết tới nơi khác, nên không sửa. Thay bằng thư mục hoặc file thật rồi làm lại.`;
    } catch {
      return null;
    }
  }
  return null;
}

/** Claude files a local server under the repository root when the folder is inside one. */
export function repoRoot(folder: string): string {
  for (let dir = resolve(folder); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return resolve(folder);
  }
}

// ---------------------------------------------------------------- reading

type Read<T> = { ok: true; value: T | null } | { ok: false; why: string };

function readText(path: string): Read<string> {
  try {
    return { ok: true, value: readFileSync(path, "utf8") };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, value: null };
    return { ok: false, why: `Không đọc được ${path}.` };
  }
}

type HookFile = { hooks?: Record<string, { hooks?: unknown[] }[]> } & Record<string, unknown>;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A settings or hooks JSON whose hook part has the shape we know how to edit. */
function readHooks(path: string): Read<HookFile> {
  const text = readText(path);
  if (!text.ok || text.value === null) return text as Read<HookFile>;
  const bad: Read<HookFile> = { ok: false, why: `Không hiểu hết nội dung ${path}, nên không sửa. Mở file và sửa tay.` };
  let data: unknown;
  try {
    data = JSON.parse(text.value);
  } catch {
    return bad;
  }
  if (!isObject(data)) return bad;
  if (data.hooks !== undefined) {
    if (!isObject(data.hooks)) return bad;
    for (const groups of Object.values(data.hooks))
      if (!Array.isArray(groups) || !groups.every((g) => isObject(g) && (g.hooks === undefined || Array.isArray(g.hooks)))) return bad;
  }
  return { ok: true, value: data as HookFile };
}

function hookState(read: Read<HookFile>): Hooks {
  if (!read.ok) return "khong_ro";
  const has = EVENTS.filter((e) => read.value?.hooks?.[e]?.some((g) => g.hooks?.some(ownHook))).length;
  return has === EVENTS.length ? "du" : has ? "thieu" : "khong";
}

interface CodexBlock { from: number; to: number; own: boolean }

/** Finds `[mcp_servers.aio]` by lines. Refuses anything a line-based reading could get wrong. */
function codexBlock(text: string): { ok: true; block: CodexBlock | null } | { ok: false } {
  if (/"""|'''/.test(text)) return { ok: false };
  const lines = text.split("\n");
  const code = (l: string) => l.trim().startsWith("#") ? "" : l.trim();
  const header = /^\[\s*mcp_servers\s*\.\s*(?:aio|"aio"|'aio')\s*\]\s*(#.*)?$/;
  const starts = lines.flatMap((l, i) => (header.test(code(l)) ? [i] : []));
  for (const [i, l] of lines.entries()) {
    const c = code(l);
    // Other ways of saying the same table: appending ours next to them would break the file.
    if (/^mcp_servers\s*[=.]/.test(c) || /(^|[{,]\s*)["']?aio["']?\s*=/.test(c)) return { ok: false };
    if (/^\[\[?\s*mcp_servers\s*\.\s*["']?aio["']?\s*\./.test(c) && i >= 0) return { ok: false };
  }
  if (starts.length > 1) return { ok: false };
  if (!starts.length) return { ok: true, block: null };
  const from = starts[0]!;
  let to = from + 1;
  while (to < lines.length && !code(lines[to]!).startsWith("[")) to++;
  const body = lines.slice(from + 1, to).map(code).filter(Boolean);
  // Every line must be a complete one-line setting.
  const whole = /^(command|args|env_vars|enabled|startup_timeout_sec|tool_timeout_sec)\s*=\s*(\[.*\]|"[^"]*"|'[^']*'|true|false|\d+)\s*(#.*)?$/;
  if (!body.every((l) => whole.test(l))) return { ok: false };
  return { ok: true, block: { from, to, own: body.some((l) => l.startsWith("args") && mentionsMain(l)) } };
}

interface ClaudeEntry { command?: unknown; args?: unknown }

/** Reads only the `aio` entries of projects from ~/.claude.json. Nothing else in that file leaves here. */
function claudeEntry(env: AttachEnv, folder: string, given: string): { mcp: Entry; qua?: string; key?: string } {
  const text = readText(join(env.userHome, ".claude.json"));
  if (!text.ok) return { mcp: "khong_ro" };
  if (text.value === null) return { mcp: "khong" };
  let projects: Record<string, { mcpServers?: Record<string, ClaudeEntry> }>;
  try {
    projects = (JSON.parse(text.value) as { projects?: typeof projects }).projects ?? {};
  } catch {
    return { mcp: "khong_ro" };
  }
  const entries = Object.entries(projects).flatMap(([key, p]) => (p?.mcpServers?.aio ? [{ key, aio: p.mcpServers.aio }] : []));
  // A key may spell the folder through a link. Network paths are compared as written, never opened.
  const at = (...dirs: string[]) => entries.find(({ key }) =>
    (/^[\\/]{2}/.test(key) ? [key] : [key, realFolder(key)]).some((name) => dirs.some((d) => same(name, d))));
  const kind = (e: ClaudeEntry): Entry => (Array.isArray(e.args) && e.args.some((a) => typeof a === "string" && mentionsMain(a)) ? "co" : "khac");
  const own = at(folder, given);
  if (own) return { mcp: kind(own.aio), key: own.key };
  const root = repoRoot(folder);
  const above = same(root, folder) ? undefined : at(root);
  return above ? { mcp: kind(above.aio), qua: root } : { mcp: "khong" };
}

const paths = (folder: string) => ({
  claudeHooks: join(folder, ".claude", "settings.local.json"),
  codexHooks: join(folder, ".codex", "hooks.json"),
  codexConfig: join(folder, ".codex", "config.toml"),
  exclude: join(folder, ".git", "info", "exclude"),
});

export function attachStatus(env: AttachEnv, given: string): Status {
  const folder = realFolder(given);
  const refuse = refusal(folder);
  const none = { mcp: "khong" as Entry, hooks: "khong" as Hooks };
  const isDir = (() => { try { return statSync(folder).isDirectory(); } catch { return false; } })();
  if (!isDir) return { exists: false, claude: none, codex: none, problems: ["Không thấy thư mục này trên máy."], refuse };
  if (refuse.gan && refuse.go) return { exists: true, claude: none, codex: none, problems: [], refuse };

  const p = paths(folder);
  const links = new Map(Object.values(p).map((path) => [path, linkProblem(folder, path)]));
  const problems = [...new Set([...links.values()].filter((l): l is string => !!l))];
  const hooksOf = (path: string): Hooks => {
    if (links.get(path)) return "khong_ro";
    const read = readHooks(path);
    if (!read.ok) problems.push(read.why);
    return hookState(read);
  };
  let codexMcp: Entry = "khong_ro";
  if (!links.get(p.codexConfig)) {
    const config = readText(p.codexConfig);
    const found = config.ok ? codexBlock(config.value ?? "") : { ok: false as const };
    codexMcp = !found.ok ? "khong_ro" : !found.block ? "khong" : found.block.own ? "co" : "khac";
    if (codexMcp === "khong_ro") problems.push(`Không hiểu hết nội dung ${p.codexConfig}, nên không sửa. Mở file và sửa tay.`);
  }
  const { key: _, ...claude } = claudeEntry(env, folder, given);
  return {
    exists: true,
    claude: { ...claude, hooks: hooksOf(p.claudeHooks) },
    codex: { mcp: codexMcp, hooks: hooksOf(p.codexHooks) },
    problems,
    refuse,
  };
}

// ---------------------------------------------------------------- planning and writing

interface Write { path: string; next: string | null; what: string }
interface Plan { command: string[] | null; cwd: string; writes: Write[]; kept?: string }

const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";

function planHooks(path: string, client: string, action: Action): Write | null {
  const read = readHooks(path);
  if (!read.ok) throw new AioError("INVALID", read.why);
  const data: HookFile = structuredClone(read.value ?? {});
  const hooks: NonNullable<HookFile["hooks"]> = data.hooks ?? {};
  let changed = false;
  if (action === "gan") {
    for (const event of EVENTS) {
      if (hooks[event]?.some((g) => g.hooks?.some(ownHook))) continue;
      (hooks[event] ??= []).push({ hooks: [{ type: "command", command: hookCommand(client, event), timeout: HOOK_TIMEOUT }] });
      changed = true;
    }
    data.hooks = hooks;
  } else {
    for (const [event, groups] of Object.entries(hooks)) {
      const kept = groups.flatMap((g) => {
        if (!g.hooks?.some(ownHook)) return [g];
        changed = true;
        const rest = g.hooks.filter((h) => !ownHook(h));
        return rest.length ? [{ ...g, hooks: rest }] : [];
      });
      if (kept.length) hooks[event] = kept;
      else delete hooks[event];
    }
    if (changed && !Object.keys(hooks).length) delete data.hooks;
  }
  if (!changed) return null;
  const empty = !Object.keys(data).length;
  return {
    path, next: empty ? null : json(data),
    what: action === "gan" ? "thêm 3 hook của AIO (mở phiên, gửi câu, kết thúc)" : empty ? "xoá file (chỉ còn phần của AIO)" : "bỏ hook của AIO, giữ phần khác",
  };
}

const codexTable = `[mcp_servers.aio]\ncommand = "node"\nargs = [${JSON.stringify(MAIN)}, "stdio", "--client", "codex-cli"]\n`;

function planCodexConfig(path: string, action: Action): Write | null {
  const read = readText(path);
  const found = read.ok ? codexBlock(read.value ?? "") : { ok: false as const };
  if (!read.ok || !found.ok) throw new AioError("INVALID", `Không hiểu hết nội dung ${path}, nên không sửa. Mở file và sửa tay.`);
  if (found.block && !found.block.own)
    throw new AioError("INVALID", `${path} đã có máy chủ "aio" khác, không phải của AIO này. Không đụng vào.`);
  const text = read.value ?? "";
  if (action === "gan") {
    if (found.block) return null;
    const gap = !text ? "" : text.endsWith("\n") ? "\n" : "\n\n";
    return { path, next: text + gap + codexTable, what: "thêm máy chủ [mcp_servers.aio]" };
  }
  if (!found.block) return null;
  const lines = text.split("\n");
  let { from, to } = found.block;
  // Comments just above the next table belong to it, not to ours.
  while (to > from + 1 && (lines[to - 1]!.trim().startsWith("#") || !lines[to - 1]!.trim())) to--;
  while (from > 0 && !lines[from - 1]!.trim()) from--;
  const next = [...lines.slice(0, from), ...lines.slice(to)].join("\n").replace(/^\n+/, "");
  return { path, next: next.trim() ? next : null, what: next.trim() ? "bỏ máy chủ aio, giữ phần khác" : "xoá file (chỉ còn phần của AIO)" };
}

/** The clone's private ignore list, so attaching never shows up as a change in the repository. */
function planExclude(folder: string, line: string, action: Action): Write | null {
  const path = paths(folder).exclude;
  if (!existsSync(join(folder, ".git", "info"))) return null;
  const read = readText(path);
  if (!read.ok) return null;
  const lines = (read.value ?? "").split("\n").map((l) => l.replace(/\r$/, ""));
  if (action === "gan") {
    if (lines.includes(line)) return null;
    const at = lines.indexOf(MARKER);
    let next: string;
    if (at >= 0) next = [...lines.slice(0, at + 1), line, ...lines.slice(at + 1)].join("\n");
    else next = `${(read.value ?? "").replace(/\n*$/, "")}${read.value ? "\n\n" : ""}${MARKER}\n${line}\n`;
    return { path, next, what: `bỏ qua ${line} trong git trên máy này` };
  }
  const at = lines.indexOf(MARKER);
  if (at < 0) return null;
  let end = at + 1;
  while (end < lines.length && ["/.claude/settings.local.json", "/.codex/"].includes(lines[end]!)) end++;
  const block = lines.slice(at + 1, end);
  if (!block.includes(line)) return null;
  const rest = block.filter((l) => l !== line);
  const before = lines.slice(0, at);
  if (!rest.length) while (before.at(-1) === "") before.pop();
  const next = [...before, ...(rest.length ? [MARKER, ...rest] : []), ...lines.slice(end)].join("\n").replace(/\n*$/, "\n");
  return { path, next: next.trim() ? next : "", what: `thôi bỏ qua ${line} trong git` };
}

/** Everything is read and checked here, before anything is written. */
function plan(env: AttachEnv, given: string, app: App, action: Action): Plan {
  const folder = realFolder(given);
  // Checked here and not only in the list on the page: nothing below may run for a refused folder.
  const why = refusal(folder)[action];
  if (why) throw new AioError("FORBIDDEN", why);
  const status = attachStatus(env, folder);
  if (!status.exists) throw new AioError("NOT_FOUND", "Không thấy thư mục này trên máy.");
  const p = paths(folder);
  for (const path of [...(app === "codex" ? [p.codexConfig, p.codexHooks] : [p.claudeHooks]), p.exclude]) {
    const link = linkProblem(folder, path);
    if (link) throw new AioError("INVALID", link);
  }
  if (app === "codex") {
    const writes = [planCodexConfig(p.codexConfig, action), planHooks(p.codexHooks, "codex-cli", action), planExclude(folder, "/.codex/", action)];
    return { command: null, cwd: folder, writes: writes.filter((w): w is Write => !!w) };
  }
  const { mcp, qua } = status.claude;
  if (mcp === "khong_ro") throw new AioError("INVALID", "Không đọc được cấu hình Claude Code (~/.claude.json), nên không sửa.");
  if (action === "gan" && mcp === "khac")
    throw new AioError("INVALID", 'Thư mục này đã có máy chủ "aio" khác trong Claude Code. Gỡ nó bằng tay trước.');
  const command = action === "gan" && mcp === "khong"
    ? ["mcp", "add", "--scope", "local", "--transport", "stdio", "aio", "--", "node", MAIN, "stdio", "--client", "claude-code"]
    : action === "go" && mcp === "co" && !qua ? ["mcp", "remove", "aio", "--scope", "local"] : null;
  const kept = action === "go" && mcp === "co" && qua
    ? `Máy chủ aio là của cả repo ${qua}, giữ nguyên. Muốn bỏ thì gỡ ở thư mục đó.` : undefined;
  const writes = [planHooks(p.claudeHooks, "claude-code", action), planExclude(folder, "/.claude/settings.local.json", action)];
  // Claude finds an entry to remove only under the spelling it was recorded with.
  const cwd = (action === "go" && command && claudeEntry(env, folder, given).key) || folder;
  return { command, cwd, writes: writes.filter((w): w is Write => !!w), kept };
}

/** What would change, in words the user can check. */
export function describePlan(env: AttachEnv, given: string, app: App, action: Action): string[] {
  const folder = realFolder(given);
  const { command, writes, kept } = plan(env, given, app, action);
  const out = writes.map((w) => `${slashes(relative(folder, w.path))}: ${w.what}`);
  if (command) {
    const root = repoRoot(folder);
    out.unshift(`Chạy lệnh "claude ${command.slice(0, 2).join(" ")} … aio --scope local" (sửa ~/.claude.json của riêng ${same(root, folder) ? "thư mục này" : `cả repo ${root}`})`);
  }
  if (kept) out.push(kept);
  if (!out.length) return ["Không có gì cần đổi."];
  if (action === "gan") {
    out.push(`Mỗi phiên ${app === "claude" ? "Claude Code" : "Codex"} mới ở đây sẽ có công cụ AIO, được đọc việc đang mở và các thư mục đã khai; câu anh gõ được giữ 14 ngày.`);
    if (app === "codex") out.push("Codex chỉ chạy hook sau khi anh tin cậy thư mục và duyệt bằng lệnh /hooks.");
  }
  return out;
}

function backupAndWrite(env: AttachEnv, folder: string, writes: Write[]): void {
  const stamp = new Date(env.now() + 7 * 3600_000).toISOString().replace(/[-:]/g, "").slice(0, 15);
  const dir = join(env.backupDir, `${stamp}-${randomBytes(3).toString("hex")}`, basename(folder));
  for (const w of writes) {
    if (existsSync(w.path)) {
      // Keeping the relative path keeps `.claude` and `.codex` in it, which AIO's file tools never read.
      const copy = join(dir, relative(folder, w.path));
      mkdirSync(dirname(copy), { recursive: true });
      copyFileSync(w.path, copy);
    }
    if (w.next === null) {
      rmSync(w.path, { force: true });
      continue;
    }
    mkdirSync(dirname(w.path), { recursive: true });
    const tmp = `${w.path}.aio-tmp-${randomBytes(3).toString("hex")}`;
    writeFileSync(tmp, w.next, "utf8");
    replaceFile(tmp, w.path);
  }
}

export async function changeAttachment(env: AttachEnv, given: string, app: App, action: Action): Promise<string[]> {
  const folder = realFolder(given);
  const todo = plan(env, given, app, action);
  const done = describePlan(env, given, app, action);
  if (todo.command) {
    if (!env.claude) throw new AioError("INVALID", "Máy này không tìm thấy lệnh claude. Cài Claude Code rồi thử lại.");
    const r = await env.claude(todo.command, todo.cwd);
    if (r.code !== 0)
      throw new AioError("INVALID", `Lệnh claude báo lỗi, chưa sửa file nào: ${r.out.replace(/\s+/g, " ").trim().slice(0, 200) || `mã ${r.code}`}`);
  }
  backupAndWrite(env, folder, todo.writes);
  return done;
}

// ---------------------------------------------------------------- the claude command

/** Looks on PATH only, never in the folder we are about to work in: a planted claude.cmd must not run. */
export function findClaude(pathVar = process.env.PATH ?? ""): ClaudeRunner | null {
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude.bat"] : ["claude"];
  let found: string | undefined;
  for (const dir of pathVar.split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    found = names.map((n) => join(dir, n)).find((f) => existsSync(f));
    if (found) break;
  }
  if (!found) return null;
  const file = found;
  return (args, cwd) => new Promise((done) => {
    // Stops cmd.exe, including the one inside an npm shim, from running programs found in `cwd`.
    const options = { cwd, timeout: 60_000, windowsHide: true, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" } };
    const finish = (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as unknown as { code: number }).code : 1) : 0;
      done({ code, out: `${stdout}${stderr}` });
    };
    if (!/\.(cmd|bat)$/i.test(file)) return void execFile(file, args, options, finish);
    // A batch file needs cmd.exe. Arguments are our own constants and the code path.
    if ([file, ...args].some((a) => /["%\r\n]/.test(a))) return done({ code: 1, out: "Đường dẫn có ký tự không gọi được qua cmd." });
    const line = [file, ...args].map((a) => `"${a}"`).join(" ");
    execFile(process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...options, windowsVerbatimArguments: true }, finish);
  });
}

export const defaultEnv = (backupDir: string): AttachEnv =>
  ({ userHome: homedir(), claude: findClaude(), backupDir, now: Date.now });
