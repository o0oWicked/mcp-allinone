import { indexText, logEvent, mutate } from "./db.ts";
import { AioError } from "./errors.ts";
import { maxLabel } from "./label.ts";
import { conflictLinks, conflictSides, memoryById, memorySearch, sourceIdInTx } from "./memory.ts";
import { inspectSources, isStale, type SourceState } from "./sources.ts";
import { iso } from "./time.ts";
import type { Coverage, Ctx, Memory } from "./types.ts";

export type ReviewItem = Memory & {
  source: SourceState; source_ref: string | null;
  against: Pick<Memory, "id" | "body" | "said_by">[];
};
type Queue = { conflicts: ReviewItem[]; stale: ReviewItem[]; candidates: ReviewItem[] } & Coverage;
type Decision = {
  id: string; expected_revision: number; action: "xac_nhan" | "thu_hoi" | "giu_cai_nay"; body?: string;
};

function consoleOnly(ctx: Ctx) {
  if (ctx.client.name !== "console") throw new AioError("FORBIDDEN", "Hãy mở trang điều khiển trên máy để duyệt trí nhớ.");
}

export function reviewList(ctx: Ctx, { limit = 10 }: { limit?: number } = {}): Queue {
  consoleOnly(ctx);
  if (!Number.isInteger(limit) || limit < 0) throw new AioError("INVALID", "Hãy chọn giới hạn là số nguyên không âm.");
  const { items, omitted_count, omitted_reason } = memorySearch(ctx, {});
  const result: Queue = { conflicts: [], stale: [], candidates: [], omitted_count, omitted_reason };
  const links = conflictLinks(ctx);
  const byId = new Map(items.map(item => [item.id, item]));
  const bases = new Map<string, string[]>();
  for (const row of ctx.db.prepare(`SELECT memory_id,target_memory FROM memory_dep WHERE kind='dua_vao'
    AND target_memory IS NOT NULL ORDER BY target_memory`).iterate()) {
    const id = row.memory_id as string;
    if (!bases.has(id)) bases.set(id, []);
    bases.get(id)!.push(row.target_memory as string);
  }
  const seen = new Set<string>();
  let extra = 0;
  for (const { source_state, ...m } of items) {
    const item: ReviewItem = { ...m, against: [] };
    if (m.status === "xung_dot") {
      for (const { proposal, original } of links) {
        if (proposal !== m.id) continue;
        const { id, body, said_by } = byId.get(original) ?? memoryById(ctx, original);
        item.against.push({ id, body, said_by });
      }
      result.conflicts.push(item);
    } else if (m.status === "ung_vien") {
      const key = JSON.stringify([m.kind, m.body, m.reason, m.condition, m.scope_pack, m.scope_project,
        m.scope_work, m.label, m.said_by, m.source_ref, m.source.state, bases.get(m.id)]);
      if (seen.has(key)) continue;
      seen.add(key);
      if (result.candidates.length < limit) result.candidates.push(item);
      else extra++;
    } else if (isStale(m.source)) result.stale.push(item);
  }
  if (extra) {
    result.omitted_count += extra;
    result.omitted_reason.push(`Còn ${extra} ứng viên. Hãy tăng giới hạn để xem tiếp.`);
  }
  return result;
}

export function reviewDecide(ctx: Ctx, input: Decision): { memory: Memory; changed: string[] } {
  consoleOnly(ctx);
  return mutate(ctx, "reviewDecide", {}, () => {
    const current = memoryById(ctx, input.id);
    if (current.revision !== input.expected_revision) {
      throw new AioError("STALE_REVISION", "Mục đã thay đổi. Hãy tải lại trước khi duyệt.", { current });
    }
    const { action, body } = input;
    if (body !== undefined && !body.trim()) throw new AioError("INVALID", "Hãy nhập nội dung cần giữ.");
    if (!["xac_nhan", "thu_hoi", "giu_cai_nay"].includes(action)) {
      throw new AioError("INVALID", "Hãy chọn xác nhận, thu hồi hoặc giữ một bên.");
    }
    if (current.status === "bi_thay" || current.status === "thu_hoi") {
      throw new AioError("BAD_TRANSITION", "Mục đã ngừng áp dụng. Hãy tải lại danh sách.");
    }
    const at = iso(ctx.now());
    const changed = [current.id];
    if (action === "thu_hoi") {
      ctx.db.prepare("UPDATE memory SET status='thu_hoi',updated_at=?,revision=revision+1 WHERE id=?").run(at, current.id);
    } else {
      const { states, refs, readings } = inspectSources(ctx, [current]);
      if (action === "xac_nhan" && current.status !== "ung_vien" &&
        !(current.status === "hieu_luc" && (current.said_by !== "anh" || isStale(states.get(current.id)!)))) {
        throw new AioError("BAD_TRANSITION", "Mục này đã xác nhận rồi hoặc đang xung đột. Với xung đột, hãy chọn bên cần giữ.");
      }
      let label = current.label;
      if (action === "giu_cai_nay") {
        const others = conflictSides(ctx, current.id);
        if (!others.length && current.status !== "xung_dot") {
          throw new AioError("BAD_TRANSITION", "Hãy chọn một bên của xung đột đang mở.");
        }
        for (const other of others) {
          label = maxLabel(label, other.label);
          ctx.db.prepare("UPDATE memory SET status='bi_thay',updated_at=?,revision=revision+1 WHERE id=?").run(at, other.id);
          ctx.db.prepare("INSERT INTO memory_dep(memory_id,kind,target_memory) VALUES(?,'thay_cho',?)").run(current.id, other.id);
          logEvent(ctx, "reviewDecide", other.id, "bi_thay", { memory_id: current.id });
          changed.push(other.id);
        }
      }
      // A source row can be shared with other memories. Repoint just this edge.
      const ref = refs.get(current.id);
      const reading = ref && readings.get(ref);
      if (ref && reading && "hash" in reading) {
        const id = sourceIdInTx(ctx, { kind: "file", ref, hash: reading.hash });
        ctx.db.prepare("UPDATE memory_dep SET target_source=? WHERE memory_id=? AND kind='dua_vao' AND target_source IS NOT NULL")
          .run(id, current.id);
      }
      ctx.db.prepare(`UPDATE memory SET status='hieu_luc',said_by='anh',body=?,label=?,verified_at=?,updated_at=?,
        revision=revision+1 WHERE id=?`).run(body ?? current.body, label, at, at, current.id);
    }
    const memory = memoryById(ctx, current.id);
    indexText(ctx, "memory", memory.id, [memory.body, memory.reason, memory.condition].join(" "));
    logEvent(ctx, "reviewDecide", memory.id, action, { fields: body === undefined ? ["status"] : ["status", "body"] });
    return { memory, changed };
  });
}
