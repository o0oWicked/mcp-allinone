import { fileHash } from "../adapters/files.ts";
import { AioError } from "./errors.ts";
import { canSee } from "./label.ts";
import { fold } from "./text.ts";
import type { Ctx, Memory } from "./types.ts";

export type SourceState = { state: "con_nguyen" | "da_doi" | "khong_con" | "chua_kiem"; why: string };
type Reading = { hash: string } | SourceState;

export function fileSource(ctx: Ctx, ref: string) {
  const i = ref.indexOf(":");
  if (i <= 0 || i === ref.length - 1) return;
  const name = fold(ref.slice(0, i));
  const workspace = ctx.workspaces.find(w => fold(w.name) === name);
  return { workspace, path: ref.slice(i + 1) };
}

function readHash(ctx: Ctx, ref: string): Reading {
  const file = fileSource(ctx, ref);
  if (!file) return { state: "chua_kiem", why: "thiếu tên thư mục hoặc đường dẫn tệp" };
  if (!file.workspace) return { state: "chua_kiem", why: "chưa cấu hình thư mục nguồn" };
  try {
    return { hash: fileHash(ctx, { workspace: file.workspace.name, path: file.path }) };
  } catch (e) {
    if (e instanceof AioError) {
      if (e.code === "NOT_FOUND") return { state: "khong_con", why: "không còn tìm thấy tệp nguồn" };
      if (e.code === "FORBIDDEN") return { state: "chua_kiem", why: "không có quyền đọc nguồn" };
      if (e.code === "TOO_LARGE") return { state: "chua_kiem", why: "tệp nguồn quá lớn" };
    }
  }
  return { state: "chua_kiem", why: "không đọc được tệp nguồn" };
}

/** True only when this machine can read the file now and it is what the caller says it read. */
export function provenSource(ctx: Ctx, source: { kind: string; ref: string; hash?: string }): boolean {
  if (source.kind !== "file" || !source.hash?.trim()) return false;
  const reading = readHash(ctx, source.ref);
  return "hash" in reading && reading.hash === source.hash.trim();
}

const SKIPPED = "hết lượt hoặc thời gian kiểm nguồn";

type Dependency = {
  memory_id: string; target_memory: string | null; status: string | null; said_by: string | null;
  kind: string | null; ref: string | null; hash: string | null;
};

// Take one snapshot per distinct file for this read. The cap also bounds I/O with a frozen clock.
export function inspectSources(ctx: Ctx, items: Memory[], budgetMs = 150) {
  const deadline = ctx.now() + budgetMs;
  const states = new Map<string, SourceState>();
  const readings = new Map<string, Reading>();
  const refs = new Map<string, string>();
  const ids: string[] = [];
  for (const m of items) {
    const visible = canSee(ctx.client, m.label);
    if (visible) ids.push(m.id);
    states.set(m.id, { state: "chua_kiem", why: !visible ? "không có quyền xem" :
      m.said_by === "anh" ? "anh đã xác nhận" : "chưa xác minh" });
  }
  if (ids.length) {
    // Follow only evidence edges, never historical replacements or competing statements.
    const deps = ctx.db.prepare(`WITH RECURSIVE wanted(id) AS (
      SELECT value FROM json_each(?)
      UNION SELECT d.target_memory FROM memory_dep d JOIN wanted w ON d.memory_id=w.id
        WHERE d.kind='dua_vao' AND d.target_memory IS NOT NULL
    )
      SELECT d.memory_id,d.target_memory,t.status,t.said_by,s.kind,s.ref,s.hash FROM memory_dep d
      LEFT JOIN memory t ON t.id=d.target_memory LEFT JOIN source s ON s.id=d.target_source
      WHERE d.kind='dua_vao' AND d.memory_id IN (SELECT id FROM wanted)`)
      .all(JSON.stringify(ids)) as unknown as Dependency[];
    const dependents = new Map<string, string[]>();
    for (const d of deps) {
      if (d.ref == null) {
        if (d.status === "bi_thay" || d.status === "thu_hoi") {
          states.set(d.memory_id, { state: "da_doi", why: "trí nhớ làm căn cứ đã bị thay thế hoặc thu hồi" });
        } else if (d.target_memory && d.said_by !== "anh") {
          if (!dependents.has(d.target_memory)) dependents.set(d.target_memory, []);
          dependents.get(d.target_memory)!.push(d.memory_id);
        }
        continue;
      }
      refs.set(d.memory_id, d.ref);
      let state: SourceState;
      if (d.kind !== "file") state = { state: "chua_kiem", why: "chưa hỗ trợ kiểm lại loại nguồn này" };
      else {
        let reading = readings.get(d.ref);
        if (!reading && readings.size < 64 && ctx.now() < deadline) {
          reading = readHash(ctx, d.ref);
          readings.set(d.ref, reading);
        }
        if (!reading) state = { state: "chua_kiem", why: SKIPPED };
        else if ("state" in reading) state = reading;
        else if (!d.hash) state = { state: "chua_kiem", why: "thiếu mã băm ban đầu" };
        else state = reading.hash === d.hash ? { state: "con_nguyen", why: "tệp nguồn còn nguyên" }
          : { state: "da_doi", why: "nội dung tệp nguồn đã đổi" };
      }
      const known = states.get(d.memory_id);
      if (!known || !isStale(known)) states.set(d.memory_id, state);
    }
    const changed = new Set([...states].filter(([, state]) => isStale(state)).map(([id]) => id));
    for (const id of changed) {
      for (const dependent of dependents.get(id) ?? []) {
        if (changed.has(dependent)) continue;
        states.set(dependent, { state: "da_doi", why: "nguồn của trí nhớ làm căn cứ đã thay đổi" });
        changed.add(dependent);
      }
    }
    // A basis nobody had time to check leaves what rests on it unchecked too.
    const skipped = new Set([...states].filter(([, state]) => state.why === SKIPPED).map(([id]) => id));
    for (const id of skipped) {
      for (const dependent of dependents.get(id) ?? []) {
        if (skipped.has(dependent) || changed.has(dependent)) continue;
        states.set(dependent, { state: "chua_kiem", why: SKIPPED });
        skipped.add(dependent);
      }
    }
    const requested = new Set(items.map(m => m.id));
    for (const id of states.keys()) if (!requested.has(id)) states.delete(id);
  }
  return { states, refs, readings };
}

export function sourceStates(ctx: Ctx, items: Memory[], budgetMs?: number): Map<string, SourceState> {
  return inspectSources(ctx, items, budgetMs).states;
}

export function isStale(source: SourceState) {
  return source.state === "da_doi" || source.state === "khong_con";
}
