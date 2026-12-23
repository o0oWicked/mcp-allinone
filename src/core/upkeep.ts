import { lstatSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { lastGoodBackup, saveCopy } from "./backup.ts";
import { callFile } from "./calls.ts";
import type { RecordOnDisk } from "./jobs.ts";
import { DAY, vnDay } from "./time.ts";
import { LABELS } from "./types.ts";

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const done = new Set(["xong", "loi", "het_gio", "het_han_muc", "da_huy"]);

function finished(dir: string, id: string) {
  const file = join(dir, "job.json");
  if (!stat(dir)?.isDirectory() || !stat(file)?.isFile()) return false;
  const { job, pid }: RecordOnDisk = JSON.parse(readFileSync(file, "utf8"));
  return job?.id === id && done.has(job.state) && (pid === null || (Number.isSafeInteger(pid) && pid > 0))
    && ["lenh", "tho"].includes(job.kind) && LABELS.includes(job.label)
    && typeof job.workspace === "string" && !!job.workspace && typeof job.path === "string" && typeof job.title === "string"
    && (job.work_id === null || typeof job.work_id === "string") && (job.note === null || typeof job.note === "string")
    && [job.changed_files, job.old_files].every(a => a === undefined || (Array.isArray(a) && a.every(p => typeof p === "string")))
    && (job.exit_code === null || Number.isInteger(job.exit_code))
    && typeof job.started_at === "string" && typeof job.ended_at === "string"
    && Date.parse(job.ended_at) >= Date.parse(job.started_at);
}

// lstat treats a Windows junction as a link. Unlink the link itself, never descend into it.
function removeTemp(path: string) {
  const s = stat(path);
  if (!s) return;
  if (!s.isDirectory()) return unlinkSync(path);
  for (const name of readdirSync(path)) removeTemp(join(path, name));
  rmdirSync(path);
}

function cleanJobs(root: string, now: number) {
  if (!stat(root)?.isDirectory()) return;
  const outputs: { path: string; size: number; at: number }[] = [];
  let total = 0;
  for (const id of readdirSync(root)) {
    try {
      const dir = join(root, id);
      if (!finished(dir, id)) continue;
      const path = join(dir, "output.txt"), s = stat(path);
      if (s?.isFile()) {
        outputs.push({ path, size: s.size, at: s.mtimeMs });
        total += s.size;
      }
      const temp = join(dir, "temp");
      if (stat(temp)?.isDirectory()) removeTemp(temp);
    } catch { /* Missing, damaged or in use. Try the other jobs. */ }
  }
  for (const { path, size, at } of outputs.sort((a, b) => a.at - b.at)) {
    if (now - at <= 30 * DAY && total <= 300 * 1024 * 1024) break;
    try {
      if (!stat(dirname(path))?.isDirectory() || !stat(path)?.isFile()) continue;
      unlinkSync(path);
      total -= size;
    } catch { /* Still in use. */ }
  }
}

function cleanCalls(dir: string, now: number) {
  if (!stat(dir)?.isDirectory()) return;
  const cutoff = vnDay(now - 14 * DAY);
  for (const name of readdirSync(dir)) {
    if (callFile.test(name) && name.slice(0, 10) < cutoff && stat(join(dir, name))?.isFile())
      unlinkSync(join(dir, name));
  }
}

const hour = 3600_000;
const checkFiles = new Set(["copy.db", "copy.db-journal", "copy.db-wal", "copy.db-shm"]);

function cleanChecks(root: string, now: number) {
  for (const name of readdirSync(root)) {
    if (!/^aio-check-[a-zA-Z0-9]{6}$/.test(name)) continue;
    try {
      const dir = join(root, name), info = stat(dir);
      if (!info?.isDirectory() || now - info.mtimeMs <= hour) continue;
      const files = readdirSync(dir);
      if (!files.every(file => checkFiles.has(file) && stat(join(dir, file))?.isFile())) continue;
      for (const file of files) unlinkSync(join(dir, file));
      rmdirSync(dir);
    } catch { /* Missing or in use. Try the other copies. */ }
  }
}

const retryAt = new Map<string, number>();

function maintainBackup(db: DatabaseSync, copies: string, now: number) {
  if (now < (retryAt.get(copies) ?? 0)) return;
  retryAt.delete(copies);
  try {
    const good = lastGoodBackup(copies);
    if (good?.newest && now - good.at <= DAY) return;
    const made = saveCopy(db, copies, now);
    if (made.ok) return;
    try { unlinkSync(made.path); } catch { /* Keep the verification error. */ }
    console.error("AIO: Bản sao lưu mới không đạt kiểm tra.");
  } catch { console.error("AIO: Không kiểm tra hoặc tạo được bản sao lưu."); }
  retryAt.set(copies, now + hour);
}

export function upkeep(db: DatabaseSync, now = Date.now(), temp = tmpdir()) {
  let lock: DatabaseSync | undefined;
  try {
    const path = db.location();
    if (!path) return;
    const dir = dirname(path), file = join(dir, "upkeep.lock");
    if (!statSync(dir).isDirectory() || stat(file)?.isSymbolicLink()) return;
    // Separate SQLite lock, never hold the ledger's writer lock during maintenance.
    // The OS releases it on process death. The empty file can be reused immediately.
    lock = new DatabaseSync(file, { timeout: 0 });
    lock.exec("BEGIN IMMEDIATE");
    maintainBackup(db, join(dir, "backups"), now);
    try { cleanCalls(join(dir, "calls"), now); } catch { /* Retry next round. */ }
    try { cleanJobs(join(dir, "jobs"), now); } catch { /* Retry next round. */ }
    try { cleanChecks(temp, now); } catch { /* Retry next round. */ }
  } catch { /* Another process owns the lock, or storage is unavailable. */ }
  finally { try { lock?.close(); } catch { /* Best effort. */ } }
}

export function startUpkeep(db: DatabaseSync, temp = tmpdir()) {
  let timer: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    upkeep(db, Date.now(), temp);
    timer = setInterval(() => upkeep(db, Date.now(), temp), hour).unref();
  }, 3000).unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
