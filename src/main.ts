import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AioError } from "./core/errors.ts";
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
      const { saveCopy } = await import("./core/backup.ts");
      const result = saveCopy(db, join(home, "data", "backups"), now());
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
