import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logEvent, mutate, newId } from "../core/db.ts";
import { namedCommand, requireNoReference, requireNotReserved, requireOwn, workerBrief } from "../core/cards.ts";
import { erpBelow } from "../core/config.ts";
import { AioError } from "../core/errors.ts";
import { checkSlots, environment, finish, jobsRoot, load, save, waitForJob, type Job, type Plan } from "../core/jobs.ts";
import { canSee, maxLabel } from "../core/label.ts";
import { iso } from "../core/time.ts";
import type { Ctx } from "../core/types.ts";
import { sessionWork, workGet } from "../core/work.ts";
import { findWorkspace, locateFolder } from "./files.ts";

export { jobCancel, jobGet, type Job } from "../core/jobs.ts";

interface Common { op_id?: string; workspace: string; path?: string; work_id?: string; minutes?: number }
interface Command extends Common { argv?: string[]; name?: string; wait_seconds?: number }
interface Worker extends Common { worker?: "codex" | "claude"; task: string }

function prepare(ctx: Ctx, input: Command | Worker) {
  const worker = "task" in input;
  const minutes = input.minutes ?? (worker ? 60 : 10);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 120)
    throw new AioError("INVALID", "Chọn thời gian chạy lớn hơn 0 và tối đa 120 phút.");
  let argv: string[] | undefined;
  if (worker) {
    if (typeof input.task !== "string" || !input.task.trim() || (input.worker !== undefined && !["codex", "claude"].includes(input.worker)))
      throw new AioError("INVALID", "Ghi rõ việc cần giao cho Codex hoặc Claude.");
  } else {
    if ((input.name === undefined) === (input.argv === undefined))
      throw new AioError("INVALID", "Gửi name là lệnh có tên trong bản đồ, hoặc argv, chỉ một trong hai.");
    argv = input.name === undefined ? input.argv : namedCommand(findWorkspace(ctx, input.workspace, "chay"), input.name);
    if (!Array.isArray(argv) || argv.some(a => typeof a !== "string" || a.includes("\0")) || !argv[0]?.trim())
      throw new AioError("INVALID", "Truyền tên chương trình và từng đối số riêng trong argv.");
  }
  const { ws, root, real, segments } = locateFolder(ctx, input.workspace, input.path ?? ".", "chay");
  requireOwn(ctx, ws, segments);
  if (worker) findWorkspace(ctx, input.workspace, "sua");
  else {
    requireNotReserved(ws, argv!);
    requireNoReference(ctx, argv!);
  }
  // The sandbox stops writing outside the folder, not reading. So whoever may run may read every declared folder.
  if (ctx.workspaces.some(w => !canSee(ctx.client, w.label)))
    throw new AioError("FORBIDDEN", "Lệnh và thợ đọc được cả ổ đĩa, nên ứng dụng này chỉ được chạy khi được xem mọi thư mục đã khai. Người dùng nâng mức đọc của nó ở trang điều khiển, mục Thư mục.");
  const erp = erpBelow(real);
  if (erp) throw new AioError("FORBIDDEN", `Không chạy lệnh ở đây: bên trong có "${erp}" giống thư mục ERP. Chọn path là thư mục con không chứa nó.`);
  const work_id = input.work_id ?? sessionWork(ctx, [ws.name]);
  const label = work_id ? maxLabel(ws.label, workGet(ctx, work_id).work.label) : ws.label;
  const plan: Omit<Plan, "temp"> = { cwd: real, root, network: ws.rights.includes("mang"), minutes,
    ...(worker ? { worker: input.worker ?? "codex", task: workerBrief(ws) + input.task } : { argv: argv! }) };
  const job: Job = {
    id: newId("job"), kind: worker ? "tho" : "lenh", workspace: ws.name, path: segments.join("/") || ".", label,
    title: worker ? (plan.worker === "claude" ? "Giao Claude" : "Giao Codex") : input.name ? `Chạy ${input.name}` : "Chạy lệnh",
    state: "dang_chay", exit_code: null, started_at: iso(ctx.now()), ended_at: null,
    output: "", total_lines: 0, work_id, note: null,
  };
  return { job, plan };
}

async function start(ctx: Ctx, input: Command | Worker, seconds: number) {
  const deadline = performance.now() + Math.max(0, Math.min(40, seconds)) * 1000;
  const tool = "task" in input ? "workerStart" : "commandRun";
  let claimed = false;
  const id = mutate(ctx, tool, input, () => {
    const { job, plan } = prepare(ctx, input);
    checkSlots(ctx);
    const dir = join(jobsRoot(ctx), job.id);
    mkdirSync(jobsRoot(ctx), { recursive: true });
    mkdirSync(dir);
    const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "aio-job-")));
    writeFileSync(join(dir, "output.txt"), "");
    writeFileSync(join(dir, "live"), "");
    save(dir, { job, pid: null, plan: { ...plan, temp } });
    logEvent(ctx, tool, job.id, "start", { work_id: job.work_id, workspace: job.workspace, label: job.label, path: job.path,
      name: "task" in input ? null : input.name ?? null });
    claimed = true;
    return job.id;
  });

  // Only the transaction that inserted the claim gets here with claimed=true.
  // Replays fetch the current state, never argv, task text or a cached output snapshot.
  if (claimed) {
    const dir = join(jobsRoot(ctx), id);
    const failed = () => {
      const { job, plan } = load(dir);
      if (plan) rmSync(plan.temp, { recursive: true, force: true });
      finish(job, ctx.now(), "loi", "Không khởi động được tiến trình chạy. Hãy kiểm tra Node.js.");
      save(dir, { job, pid: null });
    };
    try {
      const child = spawn(process.execPath, [join(import.meta.dirname, "../jobs/runner.ts"), dir], {
        cwd: dir, env: environment(load(dir).plan!.temp), detached: true, windowsHide: true, stdio: "ignore",
      });
      child.once("error", failed);
      child.unref();
    } catch { failed(); }
  }
  return waitForJob(ctx, id, deadline);
}

export async function commandRun(ctx: Ctx, input: Command): Promise<Job> {
  if ("task" in input) throw new AioError("INVALID", "Gọi worker_start để giao việc cho thợ.");
  return start(ctx, input, input.wait_seconds ?? 15);
}

export async function workerStart(ctx: Ctx, input: Worker): Promise<Job> {
  if (!("task" in input)) throw new AioError("INVALID", "Hãy ghi rõ việc cần giao cho thợ.");
  return start(ctx, input, 0);
}
