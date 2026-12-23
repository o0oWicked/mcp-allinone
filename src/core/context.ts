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
const authors = { anh: "anh", ai: "AI, chưa đối chiếu với lời người dùng", nguon: "nguồn" };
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

export function contextGet(ctx: Ctx, input: { work_id: string; section?: Section; budget?: number; offset?: number; include_inactive?: boolean }):
  { text: string; next_offset?: number } & Coverage {
  const { work, criteria } = workGet(ctx, input.work_id);
  const items: Item[] = [];
  const add = (section: Section, line: string) => {
    if (!input.section || input.section === section) items.push({ section, line: "> " + line });
  };
  const q = (text: string | null) => quote(ctx, text);
  const when = (t: string | null) => (t ? sayWhen(t, ctx.now()) : "chưa rõ");
  const budget = Math.max(0, Math.min(input.budget ?? 3000, 12000));
  const points = ctx.db.prepare(`SELECT body,unsure,created_at FROM checkpoint WHERE work_id=?
    ORDER BY created_at DESC,rowid DESC LIMIT ?`);
  const point = (row: Record<string, unknown>, title: string) => `${title} (${when(String(row.created_at))}) ${q(String(row.body))}`
    + (row.unsure ? ` · Chưa chắc ${q(String(row.unsure))}` : "");
  if (input.section === "moc") {
    // Character offset also continues through a single checkpoint larger than the budget.
    const offset = input.offset ?? 0;
    let position = 0, text = "";
    for (const row of points.iterate(work.id, -1)) {
      const line = (position ? "\n" : "") + "> " + point(row, position ? "Mốc" : "Mốc mới nhất");
      if (position + line.length > offset) text += line.slice(Math.max(0, offset - position));
      position += line.length;
      if (text.length > budget) {
        let end = budget;
        if (end > 1 && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
        const next_offset = offset + end;
        const next = `Đọc tiếp bằng context_get với section=moc, offset=${next_offset}.`;
        return { text: text.slice(0, end), omitted_count: 1, omitted_reason: [next], next, next_offset };
      }
    }
    return { text, omitted_count: 0, omitted_reason: [] };
  }
  // Keep room for all three leading lines and the omission notice in a short handoff.
  const preview = Math.min(300, Math.max(12, Math.floor((budget - 240) / 4)));
  const short = (s: string | null) => q(s && s.length > preview ? s.slice(0, preview - 1).toWellFormed() + "…" : s);
  add("tom_tat", `Trạng thái ${statuses[work.status]} · ${work.id} · revision ${work.revision} · Việc ${input.section ? q(work.title) : short(work.title)}`);
  if (!input.section) {
    const latest = points.get(work.id, 1);
    if (latest) {
      const line = point(latest, "Mốc mới nhất");
      add("moc", line.length <= Math.min(800, budget / 3) ? line
        : `Mốc mới nhất (${when(String(latest.created_at))}) ${short(String(latest.body))} · Xem section=moc.`);
    }
  }
  const value = input.section ? q : short;
  add("tom_tat", `Bước tiếp ${value(work.next_step)}` + (work.waiting_for ? ` · Đang chờ ${value(work.waiting_for)}` : "")
    + (work.review_at ? ` · Xem lại ${when(work.review_at)}` : "")
    + (!input.section && [work.next_step, work.waiting_for].some(s => s && s.length > preview) ? " · Xem section=tom_tat." : ""));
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
  const criterion = (c: typeof criteria[number]) => {
    const state = { dat: c.evidence?.trim() ? "đạt" : "thiếu bằng chứng", truot: "trượt", chua_kiem: "chưa kiểm" }[c.status];
    add("tieu_chi", `Tiêu chí [${state}] criterion_id=${c.id} ${q(c.text)}` + (c.evidence ? ` · Bằng chứng ${q(c.evidence)}` : ""));
  };
  for (const c of criteria) if (c.status !== "dat" || !c.evidence?.trim()) criterion(c);
  const rest: SearchItem[] = [];
  for (const m of memory.items) {
    if (shown.has(m.id)) continue;
    if (m.status === "hieu_luc" && m.kind === "quyet_dinh" && !needsCheck(m)) {
      const title = m.said_by === "ai" ? "Quyết định AI ghi, chưa đối chiếu với lời người dùng" : "Quyết định có hiệu lực";
      add("quyet_dinh", `${title} ${describe(ctx, m, work)}`);
    } else rest.push(m);
  }
  add("tom_tat", `Mục tiêu ${q(work.goal)}`);
  add("tom_tat", `Phụ trách ${q(work.holder)} · Hạn ${when(work.due_at)}`);
  for (const c of criteria) if (c.status === "dat" && c.evidence?.trim()) criterion(c);
  const rank = (m: Memory) => m.scope_work ? 0 : m.scope_project ? 1 : m.scope_pack ? 2 : 3;
  for (const m of rest.sort((a, b) => Number(needsCheck(a)) - Number(needsCheck(b)) || rank(a) - rank(b))) {
    const state = m.status === "ung_vien" ? "ứng viên, chưa áp dụng" : m.status !== "hieu_luc" ? "ngừng áp dụng"
      : needsCheck(m) ? "cần kiểm lại" : "có hiệu lực";
    const section = m.kind === "quyet_dinh" && m.status === "hieu_luc" ? "quyet_dinh" : "tri_nho";
    add(section, `Trí nhớ (${kinds[m.kind]}, ${state}) ${describe(ctx, m, work)}`);
  }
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
