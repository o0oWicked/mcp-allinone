import { conflictLinks, memoriesForWork, memoryById, needsCheck, withSources, type SearchItem } from "./memory.ts";
import { workChecks } from "./packs.ts";
import { sayWhen } from "./time.ts";
import { workGet } from "./work.ts";
import type { Coverage, Ctx, Memory, Work, WorkStatus } from "./types.ts";

type Section = "tom_tat" | "quyet_dinh" | "tri_nho" | "moc" | "tieu_chi";
interface Item { section: Section; line: string; compact?: string }

const statuses: Record<WorkStatus, string> = {
  ung_vien: "ứng viên", mo: "mở", dang_lam: "đang làm", dang_cho: "đang chờ", xong: "xong", huy: "đã hủy",
};
const authors = { anh: "anh", ai: "AI, chưa xác nhận là lời anh", nguon: "nguồn" };
const kinds = { quyet_dinh: "quyết định", so_thich: "sở thích", bai_hoc: "bài học", su_that: "sự thật", cach_lam: "cách làm" };

// Keep untrusted data on one quoted line, even when it contains Markdown headings.
function quote(ctx: Ctx, text: string | null): string {
  return text === null ? "chưa rõ" : JSON.stringify(text.replace(/[\u0085\u2028\u2029]/gu, " "));
}

function describe(ctx: Ctx, m: SearchItem, work: Work): string {
  const scope = m.scope_work ? (m.scope_work === work.id ? "việc này" : "việc khác")
    : m.scope_project ? (m.scope_project === work.project_id ? "dự án này" : "dự án khác")
    : m.scope_pack ? `gói ${m.scope_pack}` : "cá nhân";
  const parts = [`[${authors[m.said_by]}, ${scope}] ${quote(ctx, m.body)}`];
  if (m.reason) parts.push(`Lý do ${quote(ctx, m.reason)}`);
  if (m.condition) parts.push(`Điều kiện ${quote(ctx, m.condition)}`);
  if (m.quote) parts.push(`Lời trích ${quote(ctx, m.quote)}`);
  if (m.source_ref || m.source.state === "da_doi") parts.push(m.source_state);
  if (m.disputed_by.length) parts.push(`đang có ý kiến khác chưa giải quyết (${m.disputed_by.join(", ")})`);
  if (m.status === "bi_thay") parts.push("đã bị thay thế");
  if (m.status === "thu_hoi") parts.push("đã thu hồi");
  return parts.join(" · ");
}

function fit(ctx: Ctx, items: Item[], hidden: number, budget: number): { text: string } & Coverage {
  const kept: Item[] = [];
  const skipped = new Set<Section>();
  let size = 0;
  for (const item of items) {
    const gap = kept.length ? 1 : 0;
    const line = size + gap + item.line.length > budget && item.compact ? item.compact : item.line;
    if (size + gap + line.length > budget) skipped.add(item.section);
    else { kept.push({ ...item, line }); size += gap + line.length; }
  }
  // Reserve space for the actual omission notice. Evict lower-priority items whole.
  const hiddenText = hidden ? `Ẩn ${hidden} mục theo nhãn dữ liệu.` : "";
  while (true) {
    const over = items.length - kept.length;
    const next = over ? `Còn ${over} mục. Hỏi section=${[...skipped].join(", ")}.` : "";
    const omitted_reason = [hiddenText, next].filter(Boolean);
    const footer = omitted_reason.join(" ");
    if (!kept.length || size + (footer ? footer.length + 1 : 0) <= budget) {
      const lines = kept.map(i => i.line);
      if (footer && footer.length <= budget) lines.push(footer);
      return { text: lines.join("\n"), omitted_count: hidden + over, omitted_reason, ...(next && { next }) };
    }
    const last = kept.at(-1)!;
    if (last.compact && last.line.length > last.compact.length) {
      size -= last.line.length - last.compact.length;
      last.line = last.compact;
      continue;
    }
    const removed = kept.pop()!;
    size -= removed.line.length + (kept.length ? 1 : 0);
    skipped.add(removed.section);
  }
}

export function contextGet(ctx: Ctx, input: { work_id: string; section?: Section; budget?: number; include_inactive?: boolean }): { text: string } & Coverage {
  const { work, criteria } = workGet(ctx, input.work_id);
  const items: Item[] = [];
  const add = (section: Section, line: string) => {
    if (!input.section || input.section === section) items.push({ section, line: "> " + line });
  };
  const q = (text: string | null) => quote(ctx, text);
  const when = (t: string | null) => (t ? sayWhen(t, ctx.now()) : "chưa rõ");
  add("tom_tat", `Việc ${q(work.title)}`);
  add("tom_tat", `Mục tiêu ${q(work.goal)}`);
  const memory = !input.section || input.section === "quyet_dinh" || input.section === "tri_nho"
    ? memoriesForWork(ctx, work, input.section, input.include_inactive) : { items: [], omitted_count: 0 };
  const shown = new Set<string>();
  const conflicts = memory.items.filter(m => m.status === "xung_dot");
  if (conflicts.length) {
    const byId = new Map(memory.items.map(m => [m.id, m]));
    const links = conflictLinks(ctx).filter(l => byId.has(l.proposal));
    const missing = new Set(links.map(l => l.original).filter(id => !byId.has(id)));
    for (const m of withSources(ctx, [...missing].map(id => memoryById(ctx, id)))) byId.set(m.id, m);
    for (const m of conflicts) {
      const sides = [m];
      for (const { original, proposal } of links) {
        if (proposal !== m.id) continue;
        sides.push(byId.get(original)!);
        shown.add(original);
      }
      const summary = sides.map(side => {
        const excerpt = side.body.length > 56 ? side.body.slice(0, 55) + "…" : side.body;
        const source = side.source.state === "da_doi" || side.source.state === "khong_con" ? " · " + side.source_state : "";
        return `[${authors[side.said_by]}] ${q(excerpt)}${source}`;
      });
      items.push({ section: "quyet_dinh",
        line: `> Xung đột chưa giải quyết (${kinds[m.kind]}) ${sides.map(side => describe(ctx, side, work)).join(" ↔ ")}`,
        compact: `> Xung đột (rút gọn) ${summary.join(" ↔ ")} · Xem section=quyet_dinh.` });
      shown.add(m.id);
    }
  }
  add("tom_tat", `Trạng thái ${statuses[work.status]} · Phụ trách ${q(work.holder)} · Bước tiếp ${q(work.next_step)}`
    + (work.waiting_for ? ` · Đang chờ ${q(work.waiting_for)}` : "")
    + ` · Hạn ${when(work.due_at)} · Xem lại ${when(work.review_at)}`);
  const rest: SearchItem[] = [];
  for (const m of memory.items) {
    if (shown.has(m.id)) continue;
    if (m.status === "hieu_luc" && m.kind === "quyet_dinh" && !needsCheck(m)) {
      add("quyet_dinh", `Quyết định có hiệu lực ${describe(ctx, m, work)}`);
    } else rest.push(m);
  }
  for (const c of criteria) {
    const state = { dat: "đạt", truot: "trượt", chua_kiem: "chưa kiểm" }[c.status];
    add("tieu_chi", `Tiêu chí [${state}] ${q(c.text)}` + (c.evidence ? ` · Bằng chứng ${q(c.evidence)}` : ""));
  }
  const latest = ctx.db.prepare(`SELECT body,unsure FROM checkpoint WHERE work_id=?
    ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(work.id);
  if (latest) add("moc", `Mốc mới nhất ${q(latest.body as string)}${latest.unsure ? ` · Chưa chắc ${q(latest.unsure as string)}` : ""}`);
  const rank = (m: Memory) => m.scope_work ? 0 : m.scope_project ? 1 : m.scope_pack ? 2 : 3;
  for (const m of rest.sort((a, b) => Number(needsCheck(a)) - Number(needsCheck(b)) || rank(a) - rank(b))) {
    const state = m.status === "ung_vien" ? "ứng viên, chưa áp dụng" : m.status !== "hieu_luc" ? "ngừng áp dụng"
      : needsCheck(m) ? "cần kiểm lại" : "có hiệu lực";
    const section = m.kind === "quyet_dinh" && m.status === "hieu_luc" ? "quyet_dinh" : "tri_nho";
    add(section, `Trí nhớ (${kinds[m.kind]}, ${state}) ${describe(ctx, m, work)}`);
  }
  const budget = Math.max(0, Math.min(input.budget ?? 3000, 12000));
  const result = fit(ctx, items, memory.omitted_count, budget);
  if (!input.section || input.section === "tieu_chi") {
    let skipped = 0;
    for (const check of workChecks(work.packs)) {
      const line = (result.text ? "\n" : "") + "> " + check;
      if (result.text.length + line.length <= budget) result.text += line;
      else skipped++;
    }
    if (skipped) {
      result.omitted_count += skipped;
      result.omitted_reason.push(`Còn ${skipped} mục kiểm trước khi giao. Hỏi section=tieu_chi.`);
      result.next ??= "Hỏi section=tieu_chi hoặc tăng budget.";
    }
  }
  return result;
}
