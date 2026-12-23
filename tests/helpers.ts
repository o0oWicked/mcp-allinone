import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { openDb } from "../src/core/db.ts";
import type { ClientInfo, Ctx, Workspace } from "../src/core/types.ts";
export function testHomeEnv(home: string) {
  const temp = mkdtempSync(join(home, "tmp-"));
  return { AIO_HOME: home, USERPROFILE: home, HOME: home, TEMP: temp, TMP: temp, TMPDIR: temp };
}

export function removeTestDir(path: string) {
  // Linear retry delays total 9.9 seconds on Windows.
  return rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 180 });
}

/** 2026-12-23 10:00 in Vietnam, a Wednesday. */
export const T0 = Date.parse("2026-12-23T03:00:00Z");
export const LOCAL: ClientInfo = { name: "claude-code", sessionId: "s1", maxLabel: "khach_hang" };
export const PHONE: ClientInfo = { name: "chatgpt", sessionId: null, maxLabel: "noi_bo" };
export function makeCtx(o: { client?: ClientInfo; workspaces?: Workspace[]; path?: string } = {}): Ctx & { clock: { t: number } } {
  const clock = { t: T0 };
  return { db: openDb(o.path ?? ":memory:"), now: () => clock.t, client: o.client ?? LOCAL, workspaces: o.workspaces ?? [], clock };
}
/** Same database and clock seen by another client. */
export const as = <C extends Ctx>(ctx: C, client: ClientInfo): C => ({ ...ctx, client });
/** Every client gets these, whatever it runs on. */
export const TOOLS = ["work_open", "work_search", "work_update", "work_decide", "work_close", "context_get", "agenda_get", "note_capture", "quick_change",
  "memory_search", "memory_record", "workspace_inspect", "file_read", "git_changes", "file_change", "document_create",
  "command_run", "worker_start", "job_get", "job_cancel", "skill_get"];
