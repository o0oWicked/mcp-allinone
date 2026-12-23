/**
 * Background jobs as the console shows them, read from <home>/data/jobs. Everything a command printed
 * is hostile text: it is cleaned, masked, and only ever put on the page as text.
 */
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { maskSecrets } from "../core/text.ts";

/** Parts written by other modules, loaded when first needed so the console runs without them. */
export type Loader = (name: "jobs" | "write") => Promise<Record<string, any> | null>;
const MODULES = { jobs: "../adapters/run.ts", write: "../adapters/write.ts" };
export const loadModule: Loader = async (name) => {
  const path = MODULES[name];
  try {
    return await import(path);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ERR_MODULE_NOT_FOUND" && err.message.includes(`${path.split("/").pop()}'`)) return null;
    throw e;
  }
};

export interface JobRow {
  id: string; kind: string; workspace: string; path: string; title: string; state: string; exit_code: number | null;
  started_at: string; ended_at: string | null; note: string | null; changed_files: string[]; output: string;
}

const LIST_MAX = 30;
const OUTPUT_LINES = 40;
const TAIL_BYTES = 8192;
export const jobsDir = (home: string) => join(home, "data", "jobs");

const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** Terminal colour and title codes, then any control character left, except newline and tab. */
const clean = (s: string): string => maskSecrets(s
  .replace(/\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)?|\u001b\[[0-?]*[ -/]*[@-~]|\u001b./g, "")
  .replace(/\r\n?/g, "\n")
  .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, ""));

/** The end of a file the job wrote. A link is not followed: a command could point one anywhere. */
function tail(file: string): string | null {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink > 1) return null;
    const length = Math.min(info.size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, "r");
    try { readSync(fd, buffer, 0, length, info.size - length); } finally { closeSync(fd); }
    const text = buffer.toString("utf8");
    // A cut file starts in the middle of a line.
    return info.size > length ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return null;
  }
}

export function listJobs(home: string): { jobs: JobRow[]; unreadable: number; more: number } {
  const dir = jobsDir(home);
  let names: string[];
  try { names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
  catch { return { jobs: [], unreadable: 0, more: 0 }; }
  const found: { id: string; job: Record<string, unknown> }[] = [];
  let unreadable = 0;
  for (const id of names) {
    try {
      // The file is the jobs module's record, { job, pid, plan }; only the job part is shown.
      const job = JSON.parse(readFileSync(join(dir, id, "job.json"), "utf8"))?.job;
      if (!job || typeof job !== "object") throw new Error("not a job");
      found.push({ id, job });
    } catch { unreadable++; }
  }
  found.sort((a, b) => str(b.job.started_at).localeCompare(str(a.job.started_at)));
  const jobs = found.slice(0, LIST_MAX).map(({ id, job }): JobRow => ({
    id, kind: str(job.kind), workspace: str(job.workspace), path: str(job.path), state: str(job.state),
    title: clean(str(job.title)).slice(0, 300),
    exit_code: typeof job.exit_code === "number" ? job.exit_code : null,
    started_at: str(job.started_at), ended_at: str(job.ended_at) || null,
    note: clean(str(job.note)).slice(0, 600) || null,
    changed_files: Array.isArray(job.changed_files) ? job.changed_files.slice(0, 50).map((f) => clean(str(f)).slice(0, 300)) : [],
    output: clean(tail(join(dir, id, "output.txt")) ?? str(job.output).slice(-TAIL_BYTES))
      .replace(/\n+$/, "").split("\n").slice(-OUTPUT_LINES).join("\n"),
  }));
  return { jobs, unreadable, more: found.length - jobs.length };
}

// ---------------------------------------------------------------- files the AI changed

export interface ChangeRow {
  id: string; at: string; tool: string; client: string; complete: boolean;
  files: { workspace: string; path: string; what: "tạo" | "sửa" | "xoá" }[];
}
export const CHANGE_ID = /^chg_[0-9a-f]{10}$/;
const CHANGE_DAYS = 30;
const CHANGE_MAX = 50;

/** From the manifests the file module keeps beside the earlier bytes. Names only, never content. */
export function listChanges(home: string, now: number): { changes: ChangeRow[]; more: number } {
  const dir = join(home, "data", "changes");
  let names: string[];
  try { names = readdirSync(dir).filter((n) => CHANGE_ID.test(n)); } catch { return { changes: [], more: 0 }; }
  const found: ChangeRow[] = [];
  for (const id of names) {
    try {
      const m = JSON.parse(readFileSync(join(dir, id, "manifest.json"), "utf8"));
      if (typeof m.at !== "number" || now - m.at > CHANGE_DAYS * 86_400_000) continue;
      found.push({
        id, at: new Date(m.at).toISOString(), tool: str(m.tool), client: str(m.client), complete: m.state === "xong",
        files: (m.entries as Record<string, unknown>[]).map((e) => ({
          workspace: str(e.workspace), path: str(e.path), what: e.before === null ? "tạo" : e.after === null ? "xoá" : "sửa",
        })),
      });
    } catch { /* being written, or not a change */ }
  }
  found.sort((a, b) => b.at.localeCompare(a.at));
  return { changes: found.slice(0, CHANGE_MAX), more: Math.max(0, found.length - CHANGE_MAX) };
}
