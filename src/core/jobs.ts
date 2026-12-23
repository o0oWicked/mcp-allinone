import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { findWorkspace } from "../adapters/files.ts";
import { cardAt, offLimits } from "./cards.ts";
import { logEvent, mutate } from "./db.ts";
import { AioError } from "./errors.ts";
import { canSee } from "./label.ts";
import { replaceFile } from "./replace.ts";
import { maskSecrets } from "./text.ts";
import { iso } from "./time.ts";
import { LABELS, type Ctx, type Label } from "./types.ts";

export interface Job {
  id: string; kind: "lenh" | "tho"; workspace: string; path: string; label: Label; title: string;
  state: "dang_chay" | "xong" | "loi" | "het_gio" | "het_han_muc" | "da_huy" | "mat_dau";
  exit_code: number | null; started_at: string; ended_at: string | null;
  output: string; total_lines: number; next_line?: number; changed_files?: string[];
  /** Those of changed_files that were there before the job. */
  old_files?: string[];
  /** Changed although the card of the folder says nobody edits there. */
  trai_the?: string[];
  changed_count?: number; changed_folders?: { folder: string; count: number }[];
  trai_the_count?: number;
  work_id: string | null; note: string | null;
}
export interface Plan {
  cwd: string; root: string; network: boolean; minutes: number;
  /** The job's own temporary folder. Outside data/, because git and others must be able to see every folder above it. */
  temp: string;
  argv?: string[]; worker?: "codex" | "claude"; task?: string;
}
export interface RecordOnDisk {
  job: Job; pid: number | null; plan?: Plan;
}
export interface Page { from_line?: number; limit?: number }

export function environment(temp: string, source = process.env) {
  const env: NodeJS.ProcessEnv = {};
  const allowed = /^(path|systemroot|windir|comspec|pathext|userprofile|appdata|localappdata|programfiles(?:\(x86\))?|programw6432|home|lang|node_env|npm_config_(?:cache|prefix))$/i;
  for (const [key, value] of Object.entries(source)) {
    if (allowed.test(key) && !/token|key|secret|password|^aio_/i.test(key)) env[key] = value;
  }
  return Object.assign(env, { TEMP: temp, TMP: temp, TMPDIR: temp });
}

export function jobsRoot(ctx: Ctx) {
  const db = ctx.db.location();
  if (!db) throw new AioError("INVALID", "Cần mở sổ AIO trên đĩa để lưu tác vụ.");
  return join(dirname(db), "jobs");
}

export function save(dir: string, data: RecordOnDisk) {
  const temp = join(dir, process.pid + ".tmp");
  writeFileSync(temp, JSON.stringify(data));
  replaceFile(temp, join(dir, "job.json"));
}

export function load(dir: string): RecordOnDisk {
  return JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));
}

export function finish(job: Job, at: number, state: Job["state"], note?: string) {
  job.state = state;
  job.ended_at = iso(at);
  if (note) job.note = [job.note, note].filter(Boolean).join(" ");
}

// The runner refreshes a lease as well as recording its PID. PID reuse cannot hold a slot forever.
function lost(dir: string, record: RecordOnDisk) {
  if (record.job.state !== "dang_chay") return false;
  if (record.pid) {
    try { process.kill(record.pid, 0); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return true; }
  }
  const live = statSync(join(dir, "live"), { throwIfNoEntry: false });
  return !live || Date.now() - live.mtimeMs > 30_000;
}

function eventOnce(ctx: Ctx, job: Job, action: "end" | "cancel") {
  if (!ctx.db.prepare("SELECT 1 FROM event WHERE object_id=? AND action=?").get(job.id, action))
    logEvent(ctx, action === "end" ? "jobGet" : "jobCancel", job.id, action,
      action === "end" ? { state: job.state, exit_code: job.exit_code } : {});
}

const lostNote = "Mất dấu tác vụ, chưa biết tiến trình còn chạy hay không. Kiểm tra thư mục trước khi chạy lại.";
const jobId = /^job_[a-f0-9]{10}$/;

// The runner alone publishes job.json. An observation must never overwrite a late result.
function observe(ctx: Ctx, id: string): Job | null {
  if (!jobId.test(id) || !ctx.db.location()) return null;
  const dir = join(jobsRoot(ctx), id);
  try {
    for (let attempt = 0; ; attempt++) {
      const record = load(dir);
      const j = record.job;
      if (!(record.pid === null || (Number.isSafeInteger(record.pid) && record.pid > 0))
        || j.id !== id || !LABELS.includes(j.label) || !["lenh", "tho"].includes(j.kind)
        || !["dang_chay", "xong", "loi", "het_gio", "het_han_muc", "da_huy", "mat_dau"].includes(j.state)
        || typeof j.workspace !== "string" || !j.workspace || typeof j.path !== "string" || typeof j.title !== "string"
        || !(j.work_id === null || typeof j.work_id === "string") || !(j.note === null || typeof j.note === "string")
        || !(j.exit_code === null || Number.isInteger(j.exit_code)) || typeof j.started_at !== "string" || !Number.isFinite(Date.parse(j.started_at))
        || !(j.state === "dang_chay" ? j.ended_at === null : typeof j.ended_at === "string" && Date.parse(j.ended_at) >= Date.parse(j.started_at))
        || ![j.changed_files, j.old_files].every(a => a === undefined || (Array.isArray(a) && a.every(p => typeof p === "string"))))
        return null;
      if (!lost(dir, record)) return j;
      if (attempt) return { ...j, state: "mat_dau", note: lostNote };
    }
  } catch { return null; }
}

function missing(ctx: Ctx, id: string): Job {
  const row = ctx.db.prepare(`SELECT tool,at,detail FROM event WHERE object_id=?
    AND action='start' AND tool IN ('commandRun','workerStart')`).get(id);
  if (!row) throw new AioError("NOT_FOUND", "Không thấy tác vụ. Gọi job_get để xem danh sách.");
  const start = JSON.parse(String(row.detail));
  return { id, kind: row.tool === "workerStart" ? "tho" : "lenh", workspace: start.workspace ?? "",
    label: LABELS.includes(start.label) ? start.label : "khach_hang", path: start.path ?? ".", title: "Thiếu hoặc hỏng hồ sơ",
    work_id: start.work_id ?? null, started_at: String(row.at), ended_at: null, exit_code: null,
    state: "mat_dau", note: lostNote, output: "", total_lines: 0 };
}

/** Called under the work mutation's lock. File edits and starts share event order.
 * A worker can keep editing after its start, so its finish time is a second lower bound. */
export function unchecked(ctx: Ctx, workId: string): string[] {
  type Check = { workspace: string; name: string; folder: string; exact: boolean; edit: number; after: number; state: string };
  const checks = new Map<string, Map<string, Check>>();
  const parts = (path: string) => path.normalize("NFC").toLowerCase().split(/[\\/]+/).filter(s => s && s !== ".");
  let unavailable = false;
  const key = (ws: string, name: string) => JSON.stringify([ws, name]);
  function changed(workspace: string, path: string, edit: number, after: number) {
    const ws = ctx.workspaces.find(w => w.name === workspace);
    if (!ws) return;
    if (!canSee(ctx.client, ws.label) || ws.mapError) {
      unavailable = true;
      return;
    }
    const file = parts(path);
    const card = cardAt(ws, file);
    if (!card?.xong_chay?.length) return;
    const mapped = parts(card.path).join("/");
    const folder = mapped || file.slice(0, -1).join("/");
    for (const name of card.xong_chay) {
      const k = key(workspace, name);
      const group = checks.get(k) ?? new Map<string, Check>();
      checks.set(k, group);
      const old = group.get(folder);
      group.set(folder, { workspace, name, folder, exact: !!mapped, edit: Math.max(old?.edit ?? 0, edit),
        after: Math.max(old?.after ?? 0, after), state: "chưa chạy" });
    }
  }
  for (const row of ctx.db.prepare(`SELECT id,at,detail FROM event WHERE object_id=? AND action='ghi'
    AND tool IN ('file_change','file_undo','document_create')`).iterate(workId)) {
    // Event order breaks ties for file writes and starts in the same millisecond.
    for (const file of JSON.parse(String(row.detail)).files ?? [])
      changed(file.workspace, file.path, Number(row.id), Date.parse(String(row.at)) - 1);
  }
  const starts = ctx.db.prepare(`SELECT id,tool,object_id,detail FROM event WHERE action='start'
    AND tool IN ('commandRun','workerStart') AND json_extract(detail,'$.work_id')=? ORDER BY id`).all(workId);
  const pending: string[] = [];
  for (const row of starts) {
    const worker = row.tool === "workerStart";
    const detail = JSON.parse(String(row.detail));
    if (!worker && detail.name) continue;
    const job = observe(ctx, String(row.object_id));
    const ws = ctx.workspaces.find(w => w.name === (detail.workspace ?? job?.workspace));
    if (!ws) continue;
    if (!job || job.work_id !== workId || job.workspace !== ws.name || job.kind !== (worker ? "tho" : "lenh")
      || job.state === "mat_dau" || job.state === "dang_chay" || !job.changed_files) {
      if (!ws.map?.the.some(c => c.xong_chay?.length)) continue;
      if (!canSee(ctx.client, ws.label) || ws.mapError) unavailable = true;
      else pending.push(`${worker ? "Thợ" : "Lệnh"} ${ws.name}: ${job?.state === "dang_chay" ? "đang chạy" : "chưa rõ file đã đổi"}`);
      continue;
    }
    const prefix = job.path === "." ? "" : job.path + "/";
    for (const path of job.changed_files) changed(ws.name, prefix + path, Number(row.id), Date.parse(job.ended_at!));
  }
  for (const row of starts) {
    if (row.tool !== "commandRun" || !checks.size) continue;
    const { workspace, name, path } = JSON.parse(String(row.detail));
    if (!name) continue;
    const job = observe(ctx, String(row.object_id));
    const group = checks.get(key(workspace ?? job?.workspace, name));
    if (!group) continue;
    const cwd = parts(job?.path ?? path ?? ".").join("/");
    for (const check of group.values()) {
      if (Number(row.id) <= check.edit) continue;
      if (cwd !== check.folder && (check.exact || (cwd && !check.folder.startsWith(cwd + "/")))) continue;
      if (!job || job.work_id !== workId || job.kind !== "lenh" || job.workspace !== check.workspace || job.state === "mat_dau") {
        check.state = "mất dấu, chưa xác nhận kết quả";
      } else if (Date.parse(job.started_at) > check.after) {
        check.state = job.state === "xong" && job.exit_code === 0 ? ""
          : job.state === "dang_chay" ? "đang chạy" : job.state === "da_huy" ? "đã hủy" : "chạy lỗi";
      }
    }
  }
  for (const group of checks.values()) {
    const c = [...group.values()].find(c => c.state);
    if (c) pending.push(`${c.name} (${c.workspace}): ${c.state}`);
  }
  if (unavailable) pending.push("Có phần chưa kiểm được từ ứng dụng này");
  return pending;
}

export function checkSlots(ctx: Ctx) {
  const active = ctx.db.prepare("SELECT object_id FROM event WHERE tool IN ('commandRun','workerStart') AND action='start' EXCEPT SELECT object_id FROM event WHERE tool='jobGet' AND action='end'").all();
  let count = 0;
  for (const { object_id } of active) {
    const id = String(object_id);
    const job = observe(ctx, id) ?? missing(ctx, id);
    if (job.state === "dang_chay") count++;
    else eventOnce(ctx, job, "end");
  }
  if (count >= 3) throw new AioError("BAD_TRANSITION", "Đã có 3 tác vụ đang chạy. Hãy chờ hoặc huỷ một tác vụ rồi thử lại.");
}

function visible(ctx: Ctx, id: string, listing = false) {
  const job = observe(ctx, id) ?? missing(ctx, id);
  try {
    if (job.workspace) findWorkspace(ctx, job.workspace);
    if (!canSee(ctx.client, job.label)) throw new AioError("FORBIDDEN", "Vượt quyền xem.");
  } catch (e) {
    if (!(e instanceof AioError)) throw e;
    if (listing) return null;
    throw new AioError("FORBIDDEN", "Hãy báo người dùng ứng dụng này không được xem tác vụ.");
  }
  if (job.state !== "dang_chay" && !ctx.db.prepare("SELECT 1 FROM event WHERE object_id=? AND action='end'").get(id))
    mutate(ctx, "jobGet", {}, () => eventOnce(ctx, job, "end"));
  return job;
}

function summary(ctx: Ctx, job: Job) {
  const { old_files, changed_files = [], output, total_lines, next_line, ...rest } = job;
  const ws = ctx.workspaces.find(w => w.name === job.workspace);
  const wrong = ws ? offLimits(ws, job.path === "." ? [] : job.path.split("/"), changed_files, old_files, job.kind === "tho") : [];
  const folders = new Map<string, number>();
  if (changed_files.length > 30) {
    for (const path of changed_files) {
      const folder = dirname(path.replaceAll("\\", "/")).replaceAll("\\", "/");
      folders.set(folder, (folders.get(folder) ?? 0) + 1);
    }
  }
  const groups = [...folders].map(([folder, count]) => ({ folder, count })).sort((a, b) => b.count - a.count);
  if (groups.length > 30) groups.push({ folder: "Các thư mục khác", count: groups.splice(29).reduce((n, g) => n + g.count, 0) });
  return { ...rest, changed_count: changed_files.length, changed_files: changed_files.slice(0, 30),
    ...(groups.length && { changed_folders: groups }), trai_the_count: wrong.length,
    ...(wrong.length && { trai_the: wrong.slice(0, 30),
      note: [job.note, `Có ${wrong.length} file đổi ở ngăn không được sửa. Báo người dùng các file trong trai_the, đừng tự sửa tiếp.`].filter(Boolean).join(" ") }) };
}

function clip(text: string, bytes: number, tail: boolean) {
  const b = Buffer.from(text);
  if (b.length <= bytes) return text;
  let i = tail ? b.length - bytes : bytes;
  while ((b[i]! & 192) === 128) i += tail ? 1 : -1;
  return (tail ? b.subarray(i) : b.subarray(0, i)).toString();
}

export function output(ctx: Ctx, job: Job, page: Page): Job {
  const info = summary(ctx, job);
  const path = join(jobsRoot(ctx), job.id, "output.txt");
  let raw: string;
  try { raw = readFileSync(path, "utf8"); }
  catch (error) {
    if (job.state === "mat_dau") return { ...info, output: "", total_lines: 0 };
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { ...info, output: "Kết quả đã được dọn", total_lines: 0 };
  }
  const text = maskSecrets(stripVTControlCharacters(raw).replace(/\r+/g, "\r").replaceAll("\r\n", "\n")
    .replace(/\r$/, "").replace(/^[^\n]*\r/gm, ""));
  const lines = text ? text.replace(/\n$/, "").split("\n") : [];
  const tail = page.from_line === undefined;
  const limit = Math.min(200, Math.max(1, Math.trunc(page.limit ?? 200)));
  let index = tail ? lines.length - 1 : Math.max(0, Math.trunc(page.from_line!) - 1);
  const result: string[] = [];
  let remaining = 16 * 1024;
  while (index >= 0 && index < lines.length && result.length < limit) {
    const line = lines[index]!;
    if (result.length && Buffer.byteLength(line) > remaining) break;
    const part = clip(line, remaining, tail);
    result.push(part);
    remaining -= Buffer.byteLength(part) + 1;
    index += tail ? -1 : 1;
    if (remaining < 0 || part !== line) break;
  }
  return { ...info, output: (tail ? result.reverse() : result).join("\n"), total_lines: lines.length,
    ...(!tail && index < lines.length ? { next_line: index + 1 } : {}) };
}

export async function waitForJob(ctx: Ctx, id: string, deadline: number) {
  let job = visible(ctx, id)!;
  while (job.state === "dang_chay" && performance.now() < deadline) {
    await delay(Math.min(80, deadline - performance.now()));
    job = visible(ctx, id)!;
  }
  return output(ctx, job, {});
}

export async function jobCancel(ctx: Ctx, { job_id }: { job_id: string }): Promise<Job> {
  const job = visible(ctx, job_id)!;
  if (job.state === "dang_chay") {
    mutate(ctx, "jobCancel", {}, () => {
      writeFileSync(join(jobsRoot(ctx), job_id, "cancel"), "");
      eventOnce(ctx, job, "cancel");
    });
  }
  return waitForJob(ctx, job_id, performance.now() + 5000);
}

export function jobGet(ctx: Ctx, input: Page & { job_id: string }): Promise<Job>;
export function jobGet(ctx: Ctx, input?: Page & { job_id?: string }): Promise<Job | { jobs: ReturnType<typeof summary>[] }>;
export async function jobGet(ctx: Ctx, input: Page & { job_id?: string } = {}) {
  if (input.job_id !== undefined) return output(ctx, visible(ctx, input.job_id)!, input);
  const jobs: ReturnType<typeof summary>[] = [];
  let omitted_count = 0;
  const rows = ctx.db.prepare("SELECT object_id FROM event WHERE tool IN ('commandRun','workerStart') AND action='start' ORDER BY id DESC").all();
  for (const row of rows) {
    const job = visible(ctx, String(row.object_id), true);
    if (job) jobs.push(summary(ctx, job));
    else omitted_count++;
    if (jobs.length === 20) break;
  }
  return { jobs, omitted_count, omitted_reason: omitted_count ? "Vượt quyền xem của ứng dụng." : null };
}
