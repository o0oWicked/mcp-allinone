import { existsSync, readdirSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AioError } from "./core/errors.ts";
import { DAY } from "./core/time.ts";
import type { Ctx } from "./core/types.ts";

// node:sqlite prints an experimental notice on load, which clients would show as hook or server noise.
process.removeAllListeners("warning");
process.on("warning", w => { if (w.name !== "ExperimentalWarning") console.error(w.name, w.message); });

const [command, ...args] = process.argv.slice(2);
const home = resolve(process.env.AIO_HOME || join(import.meta.dirname, ".."));
const path = join(home, "data", "aio.db");

function localArgs(hook: boolean) {
  const { values } = parseArgs({ args, options: {
    client: { type: "string" }, event: { type: "string" },
  } });
  if ((values.client !== "claude-code" && values.client !== "codex-cli") || (!hook && values.event !== undefined))
    throw new AioError("INVALID", "Chọn --client claude-code hoặc --client codex-cli.");
  return { client: values.client, event: values.event };
}

const copies = join(home, "data", "backups");
const KEEP = 14;

/** Copies, proves the copy opens, and only then removes old ones. */
async function saveCopy(db: DatabaseSync, now: number) {
  const { backup, checkBackup, pruneBackups } = await import("./core/backup.ts");
  const copy = backup(db, copies, now);
  const { ok, why } = checkBackup(copy.path);
  return { ...copy, ok, why, removed: ok ? pruneBackups(copies, KEEP).removed.length : 0 };
}

function copiedWithin(ms: number, now: number) {
  if (!existsSync(copies)) return false;
  return readdirSync(copies).some(f => /^aio-.*\.db$/.test(f) && now - statSync(join(copies, f)).mtimeMs < ms);
}

async function run() {
  if (command === "hook") {
    const { client, event } = localArgs(true);
    (await import("./hooks/hook.ts")).runHook(path, client, event);
    return;
  }
  if (command === "check-backup" && args.length === 1) {
    const { checkBackup } = await import("./core/backup.ts");
    const result = checkBackup(args[0]!);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const { openDb } = await import("./core/db.ts");
  if (command === "http" && !args.length) {
    const { startHttp } = await import("./server/http.ts");
    await startHttp(path);
    return;
  }
  if (command === "dashboard" && !args.length) {
    const { startDashboard } = await import("./dashboard/server.ts");
    await startDashboard(home);
    return;
  }
  const now = Date.now;
  if (command === "backup" && !args.length) {
    const db = openDb(path);
    try {
      const result = await saveCopy(db, now());
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 1;
    } finally { db.close(); }
    return;
  }
  const local = (client: string): Ctx => ({
    client: { name: client, maxLabel: "khach_hang", sessionId: null },
    workspaces: [], now, db: openDb(path),
  });
  if (command === "projects" && !args.length) {
    const { seedProjects } = await import("./core/seed.ts");
    const ctx = local("cli");
    try { console.log(JSON.stringify(seedProjects(ctx, join(home, "config", "projects.yaml")))); }
    finally { ctx.db.close(); }
    return;
  }
  if (command === "stdio") {
    const { client } = localArgs(false);
    const { startStdio } = await import("./server/stdio.ts");
    const ctx = local(client);
    await startStdio(ctx, home);
    // A client starts this process most days, so no separate scheduler is needed for a daily copy.
    setTimeout(async () => {
      if (!ctx.db.isOpen || copiedWithin(DAY, now())) return;
      try { if (!(await saveCopy(ctx.db, now())).ok) console.error("AIO: bản sao lưu mới không đạt kiểm tra."); }
      catch (e) { console.error(e instanceof AioError ? e.message : "AIO: không sao lưu được."); }
    }, 10_000).unref();
    return;
  }
  throw new AioError("INVALID", "Dùng stdio, http, hook, dashboard, projects, backup hoặc check-backup <tệp>. Xem README.md.");
}

try {
  await run();
} catch (error) {
  if (command !== "hook") {
    console.error(error instanceof AioError ? error.message : "Không chạy được AIO. Kiểm tra tham số, cấu hình và quyền truy cập.");
    process.exitCode = 1;
  }
}
