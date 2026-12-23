import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { findWorkspace } from "../adapters/files.ts";
import { offLimits } from "./cards.ts";
import { logEvent, mutate } from "./db.ts";
import { AioError } from "./errors.ts";
import { canSee } from "./label.ts";
import { replaceFile } from "./replace.ts";
import { maskSecrets } from "./text.ts";
import { iso } from "./time.ts";
import type { Ctx, Label } from "./types.ts";

export interface Job {
  id: string; kind: "lenh" | "tho"; workspace: string; path: string; label: Label; title: string;
  state: "dang_chay" | "xong" | "loi" | "het_gio" | "het_han_muc" | "da_huy" | "mat_dau";
  exit_code: number | null; started_at: string; ended_at: string | null;
  output: string; total_lines: number; next_line?: number; changed_files?: string[];
  /** Those of changed_files that were there before the job. */
  old_files?: string[];
  /** Changed although the card of the folder says nobody edits there. */
  trai_the?: string[];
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

function eventOnce(ctx: Ctx, id: string, action: "end" | "cancel") {
  if (!ctx.db.prepare("SELECT 1 FROM event WHERE object_id=? AND action=?").get(id, action))
    logEvent(ctx, action === "end" ? "jobGet" : "jobCancel", id, action);
}

// Caller holds the ledger write lock. Re-read after a failed liveness check: the runner
// might have published its final record just before exiting.
function observe(ctx: Ctx, dir: string) {
  const record = load(dir);
  if (lost(dir, record)) {
    const latest = load(dir);
    if (lost(dir, latest)) {
      finish(latest.job, ctx.now(), "mat_dau", "Không còn liên lạc với tiến trình chạy. Hãy kiểm tra thư mục trước khi chạy lại.");
      save(dir, latest);
    }
    return latest.job;
  }
  return record.job;
}

export function checkSlots(ctx: Ctx) {
  const active = ctx.db.prepare("SELECT object_id FROM event WHERE tool IN ('commandRun','workerStart') AND action='start' EXCEPT SELECT object_id FROM event WHERE tool='jobGet' AND action='end'").all();
  let count = 0;
  for (const { object_id } of active) {
    const job = observe(ctx, join(jobsRoot(ctx), String(object_id)));
    if (job.state === "dang_chay") count++;
    else eventOnce(ctx, job.id, "end");
  }
  if (count >= 3) throw new AioError("BAD_TRANSITION", "Đã có 3 tác vụ đang chạy. Hãy chờ hoặc huỷ một tác vụ rồi thử lại.");
}

function visible(ctx: Ctx, id: string, listing = false) {
  if (!/^job_[a-f0-9]{10}$/.test(id) || !existsSync(join(jobsRoot(ctx), id, "job.json")))
    throw new AioError("NOT_FOUND", "Không thấy tác vụ. Gọi jobGet để xem danh sách.");
  const dir = join(jobsRoot(ctx), id);
  const record = load(dir);
  const job = record.job;
  try {
    findWorkspace(ctx, job.workspace);
    if (!canSee(ctx.client, job.label)) throw new AioError("FORBIDDEN", "Vượt quyền xem.");
  } catch (e) {
    if (!(e instanceof AioError)) throw e;
    if (listing) return null;
    throw new AioError("FORBIDDEN", "Hãy báo người dùng ứng dụng này không được xem tác vụ.");
  }
  if (job.state === "dang_chay" && !lost(dir, record)) return job;
  return mutate(ctx, "jobGet", {}, () => {
    const current = observe(ctx, dir);
    if (current.state !== "dang_chay") eventOnce(ctx, id, "end");
    return current;
  });
}

function clip(text: string, bytes: number, tail: boolean) {
  const b = Buffer.from(text);
  if (b.length <= bytes) return text;
  let i = tail ? b.length - bytes : bytes;
  while ((b[i]! & 192) === 128) i += tail ? 1 : -1;
  return (tail ? b.subarray(i) : b.subarray(0, i)).toString();
}

export function output(ctx: Ctx, job: Job, page: Page): Job {
  const path = join(jobsRoot(ctx), job.id, "output.txt");
  const raw = readFileSync(path, "utf8");
  const text = maskSecrets(stripVTControlCharacters(raw).replace(/\r\n?/g, "\n"));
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
  const ws = ctx.workspaces.find(w => w.name === job.workspace);
  const wrong = ws ? offLimits(ws, job.path === "." ? [] : job.path.split("/"), job.changed_files ?? [], job.old_files, job.kind === "tho") : [];
  const { old_files: _, ...rest } = job;
  job = rest;
  if (wrong.length) job = { ...job, trai_the: wrong,
    note: [job.note, `Có ${wrong.length} file đổi ở ngăn không được sửa. Báo người dùng các file trong trai_the, đừng tự sửa tiếp.`].filter(Boolean).join(" ") };
  return { ...job, output: (tail ? result.reverse() : result).join("\n"), total_lines: lines.length,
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
      eventOnce(ctx, job_id, "cancel");
    });
  }
  return waitForJob(ctx, job_id, performance.now() + 5000);
}

export function jobGet(ctx: Ctx, input: Page & { job_id: string }): Promise<Job>;
export function jobGet(ctx: Ctx, input?: Page & { job_id?: string }): Promise<Job | { jobs: Job[] }>;
export async function jobGet(ctx: Ctx, input: Page & { job_id?: string } = {}) {
  if (input.job_id !== undefined) return output(ctx, visible(ctx, input.job_id)!, input);
  const jobs: Job[] = [];
  let omitted_count = 0;
  const rows = ctx.db.prepare("SELECT object_id FROM event WHERE tool IN ('commandRun','workerStart') AND action='start' ORDER BY id DESC").all();
  for (const row of rows) {
    const job = visible(ctx, String(row.object_id), true);
    if (job) jobs.push(output(ctx, job, input));
    else omitted_count++;
    if (jobs.length === 20) break;
  }
  return { jobs, omitted_count, omitted_reason: omitted_count ? "Vượt quyền xem của ứng dụng." : null };
}
