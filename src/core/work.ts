import { indexText, logEvent, mutate, newId } from "./db.ts";
import { AioError } from "./errors.ts";
import { unchecked } from "./jobs.ts";
import { canSee, maxLabel } from "./label.ts";
import { memoryById, projectLabel, recordMemoryInTx, requireVisible } from "./memory.ts";
import { projectSources } from "./project.ts";
import { fold, ftsQuery } from "./text.ts";
import { iso, parseWhen } from "./time.ts";
import type { Coverage, Criterion, Ctx, Label, Pack, Reminder, Risk, Work, WorkStatus } from "./types.ts";

interface OpenInput {
  workspace?: string;
  op_id?: string;
  work_id?: string;
  title?: string;
  goal?: string;
  packs?: Pack[];
  risk?: Risk;
  project_id?: string;
  criteria?: string[];
  holder?: string;
  next_step?: string;
  due_at?: string;
  review_at?: string;
  label?: Label;
  candidate?: boolean;
}

interface Checkpoint { body: string; unsure?: string }
interface UpdateInput {
  op_id?: string;
  work_id: string;
  expected_revision: number;
  goal?: string;
  title?: string;
  criteria?: string[];
  status?: WorkStatus;
  holder?: string | null;
  next_step?: string | null;
  waiting_for?: string | null;
  due_at?: string | null;
  review_at?: string | null;
  risk?: Risk;
  checkpoint?: Checkpoint;
  results?: CloseInput["results"];
}

interface CloseInput {
  op_id?: string;
  work_id: string;
  expected_revision: number;
  outcome: "xong" | "huy";
  results?: { criterion_id: string; status: Criterion["status"]; evidence?: string }[];
  summary: string;
  unchecked_reason?: string;
  lessons?: string[];
}

const open = ["mo", "dang_lam", "dang_cho"];
const workSql = "SELECT w.*,p.label project_label FROM work w LEFT JOIN project p ON p.id=w.project_id";
type Row = Omit<Work, "packs"> & { packs: string; project_label: Label | null };

function decode(ctx: Ctx, row: Row): Work {
  const { packs, project_label, ...w } = row;
  const parsed: Pack[] = JSON.parse(packs);
  const label = maxLabel(w.label, project_label ?? "cong_khai", parsed.includes("erp") ? "khach_hang" : "cong_khai");
  return { ...w, packs: parsed, label };
}

export function workGet(ctx: Ctx, id: string): { work: Work; criteria: Criterion[] } {
  const row = ctx.db.prepare(`${workSql} WHERE w.id=?`).get(id) as unknown as Row | undefined;
  if (!row) throw new AioError("NOT_FOUND", "Không tìm thấy việc. Hãy kiểm tra mã việc.");
  const work = decode(ctx, row);
  requireVisible(ctx, work.label);
  const criteria = ctx.db.prepare("SELECT * FROM criterion WHERE work_id=? AND req_version=? ORDER BY rowid")
    .all(id, work.req_version).map(c => ({ ...c } as unknown as Criterion));
  return { work, criteria };
}

export function workSearch(ctx: Ctx, input: { query?: string; status?: WorkStatus; project_id?: string; limit?: number }):
  { items: Work[] } & Coverage {
  const args: string[] = [];
  const where = ["1"];
  if (input.status) { where.push("w.status=?"); args.push(input.status); }
  if (input.project_id) { where.push("w.project_id=?"); args.push(input.project_id); }
  if (input.query?.trim()) {
    const q = ftsQuery(input.query);
    if (!q) return { items: [], omitted_count: 0, omitted_reason: [] };
    where.push("w.id IN (SELECT ref FROM search_fts WHERE kind='work' AND search_fts MATCH ?)");
    args.push(q);
  }
  const items: Work[] = [];
  let hidden = 0, over = 0;
  for (const row of ctx.db.prepare(`${workSql} WHERE ${where.join(" AND ")} ORDER BY w.updated_at DESC,w.rowid DESC`).iterate(...args)) {
    const work = decode(ctx, row as unknown as Row);
    if (!canSee(ctx.client, work.label)) hidden++;
    else if (input.limit != null && items.length >= input.limit) over++;
    else items.push(work);
  }
  const omitted_reason: string[] = [];
  if (hidden) omitted_reason.push("Bị giới hạn theo nhãn dữ liệu.");
  if (over) omitted_reason.push("Vượt giới hạn kết quả. Hãy tăng limit.");
  return { items, omitted_count: hidden + over, omitted_reason };
}

function refresh(ctx: Ctx, id: string) {
  const { work, criteria } = workGet(ctx, id);
  const checkpoints = ctx.db.prepare("SELECT body,unsure FROM checkpoint WHERE work_id=?").all(id);
  indexText(ctx, "work", id, [work.title, work.goal, work.next_step, work.waiting_for,
    ...criteria.map(c => c.text), ...checkpoints.flatMap(c => [c.body, c.unsure])].join(" "));
  return work;
}

function validateCriteria(ctx: Ctx, texts: string[]) {
  if (texts.some(t => !t.trim())) throw new AioError("INVALID", "Hãy ghi rõ nội dung từng tiêu chí.");
  return texts.map(t => t.trim());
}

function insertCriterion(ctx: Ctx, work_id: string, text: string, version: number) {
  ctx.db.prepare("INSERT INTO criterion(id,work_id,text,req_version) VALUES(?,?,?,?)")
    .run(newId("tc"), work_id, text, version);
}

/** Call inside a transaction. The caller logs the event, because only it knows why the work exists. */
export function insertWork(ctx: Ctx, input: OpenInput): Work {
  if (!input.title?.trim() || !input.goal?.trim()) {
    throw new AioError("INVALID", "Hãy nhập cả tiêu đề và mục tiêu để mở việc.");
  }
  const packs = input.packs?.length ? [...new Set(input.packs)] : ["chung"];
  const label = maxLabel(input.label ?? "noi_bo", projectLabel(ctx, input.project_id ?? null),
    packs.includes("erp") ? "khach_hang" : "cong_khai");
  requireVisible(ctx, label);
  const at = iso(ctx.now());
  const id = newId("w");
  ctx.db.prepare(`INSERT INTO work(id,title,goal,status,risk,packs,project_id,holder,next_step,due_at,review_at,
    label,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.title.trim(), input.goal.trim(),
    input.candidate ? "ung_vien" : "mo", input.risk ?? "R1", JSON.stringify(packs), input.project_id ?? null,
    input.holder?.trim() || null, input.next_step?.trim() || null, input.due_at == null ? null : parseWhen(input.due_at),
    input.review_at == null ? null : parseWhen(input.review_at), label, at, at);
  for (const text of validateCriteria(ctx, input.criteria ?? [])) insertCriterion(ctx, id, text, 1);
  return refresh(ctx, id);
}

/** Resolve only inside the original mutation, after the op_id replay check. */
export function sessionWork(ctx: Ctx, workspaces: string[]): string | null {
  const { sessionId, name } = ctx.client;
  if (!sessionId || !ctx.db.prepare("SELECT 1 FROM session WHERE id=? AND client=?").get(sessionId, name)) return null;
  const rows = ctx.db.prepare(`SELECT DISTINCT w.id FROM work w JOIN event e ON e.object_id=w.id
    WHERE e.tool='workOpen' AND e.session_id=? AND e.client=? AND w.status IN ('mo','dang_lam','dang_cho') LIMIT 2`)
    .all(sessionId, name);
  if (rows.length !== 1) return null;
  const id = String(rows[0]!.id);
  const opened = ctx.db.prepare(`SELECT json_extract(detail,'$.workspace') workspace FROM event
    WHERE tool='workOpen' AND session_id=? AND client=? AND object_id=?`).all(sessionId, name, id);
  try {
    const { work } = workGet(ctx, id);
    const sources = work.project_id ? projectSources(ctx, work.project_id) : [];
    for (const workspace of new Set(workspaces)) {
      if (opened.some(row => row.workspace === workspace)) continue;
      const ws = ctx.workspaces.find(w => w.name === workspace);
      if (!ws || !sources.some(s => s.kind !== "doc" && s.path === ws.path)) return null;
    }
  } catch (error) {
    if (error instanceof AioError && error.code === "FORBIDDEN") return null;
    throw error;
  }
  return id;
}

export function workOpen(ctx: Ctx, input: OpenInput) {
  const result = mutate(ctx, "workOpen", input, () => {
    const created = input.work_id == null;
    const work = created ? insertWork(ctx, input) : workGet(ctx, input.work_id!).work;
    if (ctx.client.sessionId) {
      const at = iso(ctx.now());
      ctx.db.prepare(`INSERT INTO session(id,client,work_id,started_at,last_seen) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET work_id=excluded.work_id,last_seen=excluded.last_seen`)
        .run(ctx.client.sessionId, ctx.client.name, work.id, at, at);
    }
    logEvent(ctx, "workOpen", work.id, created ? "tao" : "tiep_tuc", { workspace: input.workspace });
    const title = fold(work.title);
    const similar = workSearch(ctx, {}).items.filter(w => w.id !== work.id && open.includes(w.status)
      && (fold(w.title).includes(title) || title.includes(fold(w.title)) || fold(w.goal) === fold(work.goal)))
      .map(({ id, title, status }) => ({ id, title, status }));
    return { work, created, similar };
  });
  // mutate can return a cached response without running the callback.
  requireVisible(ctx, result.work.label);
  if (input.op_id) {
    workGet(ctx, result.work.id);
    const visible = new Set(workSearch(ctx, {}).items.map(w => w.id));
    result.similar = result.similar.filter(w => visible.has(w.id));
  }
  return result;
}

function revision(ctx: Ctx, work: Work, expected: number) {
  if (work.revision !== expected) {
    throw new AioError("STALE_REVISION", "Việc đã thay đổi. Hãy đọc lại rồi cập nhật với phiên bản mới.", { current: work });
  }
}

function transition(ctx: Ctx, old: Work, next: Work, checkpoint?: Checkpoint) {
  if (old.status === "xong" || old.status === "huy") {
    if (next.status !== "mo" || !checkpoint?.body?.trim()) {
      throw new AioError("BAD_TRANSITION", "Để mở lại, chọn mo và ghi lý do trong checkpoint.body.");
    }
  } else if (next.status === "xong" || next.status === "huy") {
    throw new AioError("BAD_TRANSITION", "Hãy dùng work_close để hoàn thành hoặc hủy việc.");
  } else if (old.status === "ung_vien" ? !["ung_vien", "mo"].includes(next.status) : !open.includes(next.status)) {
    throw new AioError("BAD_TRANSITION", "Hãy chuyển ứng viên sang mo trước. Việc đã mở không thể trở lại ứng viên.");
  }
  if (next.status === "dang_lam" && !next.holder) {
    throw new AioError("BAD_TRANSITION", "Hãy ghi người phụ trách (holder) trước khi làm.");
  }
  if (next.status === "dang_cho" && (!next.waiting_for || !next.review_at)) {
    throw new AioError("BAD_TRANSITION", "Hãy ghi điều đang chờ (waiting_for) và thời điểm xem lại (review_at).");
  }
}

function checkpoint(ctx: Ctx, work_id: string, data: Checkpoint) {
  if (!data.body?.trim()) throw new AioError("INVALID", "Hãy ghi nội dung mốc công việc.");
  const id = newId("moc");
  ctx.db.prepare("INSERT INTO checkpoint(id,work_id,body,unsure,client,created_at) VALUES(?,?,?,?,?,?)")
    .run(id, work_id, data.body, data.unsure ?? null, ctx.client.name, iso(ctx.now()));
  return id;
}

function reviseCriteria(ctx: Ctx, work: Work, current: Criterion[], texts: string[], goalChanged: boolean) {
  // Match each occurrence once. Removed rows retain their old version for history.
  const remaining = [...current];
  const kept: Criterion[] = [];
  const added: string[] = [];
  for (const text of texts) {
    const index = remaining.findIndex(c => c.text === text);
    if (index < 0) added.push(text);
    else kept.push(remaining.splice(index, 1)[0]!);
  }
  if (!goalChanged && !added.length && !remaining.length) return [];
  work.req_version++;
  for (const c of kept) {
    c.req_version = work.req_version;
    if (goalChanged) { c.status = "chua_kiem"; c.evidence = null; }
    ctx.db.prepare("UPDATE criterion SET req_version=?,status=?,evidence=? WHERE id=?")
      .run(c.req_version, c.status, c.evidence, c.id);
  }
  for (const text of added) insertCriterion(ctx, work.id, text, work.req_version);
  return goalChanged ? kept : [];
}

function applyResults(ctx: Ctx, criteria: Criterion[], results: CloseInput["results"]) {
  const seen = new Set<string>();
  for (const r of results ?? []) {
    const c = criteria.find(c => c.id === r.criterion_id);
    if (!c || seen.has(c.id) || !["dat", "truot", "chua_kiem"].includes(r.status)) {
      throw new AioError("INVALID", "Hãy gửi một kết quả hợp lệ cho mỗi tiêu chí hiện tại.");
    }
    seen.add(c.id);
    c.status = r.status;
    c.evidence = r.evidence?.trim() || null;
    ctx.db.prepare("UPDATE criterion SET status=?,evidence=? WHERE id=?").run(c.status, c.evidence, c.id);
  }
  return [...seen];
}

function previous(old: Work, work: Work, criteria?: Criterion[]) {
  const fields = (Object.keys(old) as (keyof Work)[]).filter(k => k !== "packs" && old[k] !== work[k]);
  return { ...Object.fromEntries(fields.map(k => [k, old[k]])), ...(criteria && { criteria }) };
}

export function workUpdate(ctx: Ctx, input: UpdateInput) {
  const result = mutate(ctx, "workUpdate", input, () => {
    const { work: old, criteria } = workGet(ctx, input.work_id);
    revision(ctx, old, input.expected_revision);
    const w = { ...old };
    if (input.title !== undefined) w.title = input.title.trim();
    if (input.goal !== undefined) w.goal = input.goal.trim();
    if (!w.title || !w.goal) throw new AioError("INVALID", "Hãy giữ tiêu đề và mục tiêu có nội dung.");
    for (const field of ["holder", "next_step", "waiting_for"] as const) {
      if (input[field] !== undefined) w[field] = input[field]?.trim() || null;
    }
    for (const field of ["due_at", "review_at"] as const) {
      const value = input[field];
      if (value !== undefined) {
        if (field === "review_at" && (input.status ?? old.status) === "dang_cho" && !value?.trim()) {
          throw new AioError("BAD_TRANSITION", "Hãy ghi thời điểm xem lại (review_at).");
        }
        w[field] = value === null ? null : parseWhen(value);
      }
    }
    w.status = input.status ?? old.status;
    if (old.status === "dang_cho" && w.status !== old.status && input.waiting_for === undefined) w.waiting_for = null;
    // Whoever starts the work without naming anyone is the one doing it.
    if (w.status === "dang_lam" && !w.holder && input.holder === undefined) w.holder = ctx.client.name;
    w.risk = input.risk ?? old.risk;
    transition(ctx, old, w, input.checkpoint);
    const texts = input.criteria ? validateCriteria(ctx, input.criteria) : criteria.map(c => c.text);
    const affected_criteria = reviseCriteria(ctx, w, criteria.map(c => ({ ...c })), texts, w.goal !== old.goal);
    ctx.db.prepare(`UPDATE work SET title=?,goal=?,status=?,risk=?,holder=?,next_step=?,waiting_for=?,due_at=?,
      review_at=?,closed_at=NULL,req_version=?,revision=revision+1,updated_at=? WHERE id=?`)
      .run(w.title, w.goal, w.status, w.risk, w.holder, w.next_step, w.waiting_for, w.due_at, w.review_at,
        w.req_version, iso(ctx.now()), w.id);
    const checkpoint_id = input.checkpoint ? checkpoint(ctx, w.id, input.checkpoint) : null;
    const current = workGet(ctx, w.id);
    const seen = applyResults(ctx, current.criteria, input.results);
    const prior = w.req_version !== old.req_version ? criteria : seen.length ? criteria.filter(c => seen.includes(c.id)) : undefined;
    const before = previous(old, current.work, prior);
    logEvent(ctx, "workUpdate", w.id, "cap_nhat", { checkpoint_id, fields: Object.keys(before), before });
    const reminder = input.checkpoint && input.next_step === undefined && old.next_step
      ? `Bước tiếp vẫn là “${old.next_step}”. Nếu đã đổi, gửi next_step mới hoặc null để xóa.` : undefined;
    return { work: refresh(ctx, w.id), affected_criteria: affected_criteria.filter(c => !seen.includes(c.id)), ...(reminder && { reminder }) };
  });
  requireVisible(ctx, result.work.label);
  if (input.op_id) workGet(ctx, result.work.id);
  return result;
}

export function workDecide(ctx: Ctx, input: {
  op_id?: string; work_id: string; body: string; reason?: string; quote?: string; replaces?: string[]; based_on?: string[];
}) {
  const result = mutate(ctx, "workDecide", input, () => {
    if (!input.work_id) throw new AioError("INVALID", "Hãy chọn việc cần ghi quyết định.");
    const { memory, note } = recordMemoryInTx(ctx, {
      kind: "quyet_dinh", scope_work: input.work_id, body: input.body, reason: input.reason,
      quote: input.quote, replaces: input.replaces,
    }, "workDecide");
    return { decision: memory, verified: memory.said_by === "anh", note };
  });
  requireVisible(ctx, result.decision.label);
  // A cached result may predate a change in the label of what it rests on.
  if (input.op_id) memoryById(ctx, result.decision.id);
  if (input.op_id) workGet(ctx, result.decision.scope_work!);
  return result;
}

function visibleReminders(ctx: Ctx, reminders: Reminder[]): Reminder[] {
  const labels = ctx.db.prepare(`SELECT n.label,p.label project_label FROM note n
    LEFT JOIN project p ON p.id=n.project_id WHERE n.id=?`);
  return reminders.filter(r => {
    if (!r.note_id) return true;
    const note = labels.get(r.note_id);
    return note && canSee(ctx.client, note.label as Label)
      && (!note.project_label || canSee(ctx.client, note.project_label as Label));
  });
}

export function workClose(ctx: Ctx, input: CloseInput) {
  const result = mutate(ctx, "workClose", input, () => {
    const { work, criteria } = workGet(ctx, input.work_id);
    revision(ctx, work, input.expected_revision);
    if (!(open.includes(work.status) || (work.status === "ung_vien" && input.outcome === "huy"))
      || !["xong", "huy"].includes(input.outcome)) {
      throw new AioError("BAD_TRANSITION", "Chỉ đóng việc đang mở. Với ứng viên, hãy mở việc hoặc hủy.");
    }
    if (!input.summary?.trim()) {
      throw new AioError("BAD_TRANSITION", input.outcome === "huy" ? "Hãy ghi lý do hủy trong summary." : "Hãy ghi tóm tắt kết quả.");
    }
    const left = input.outcome === "xong" ? unchecked(ctx, work.id) : [];
    if (left.length && !input.unchecked_reason?.trim()) {
      throw new AioError("BAD_TRANSITION", "Chưa đóng việc. Chạy lệnh còn thiếu bằng command_run với work_id, workspace và name, xem kết quả bằng job_get. Nếu người dùng chấp nhận hoặc AIO không chạy được, gửi lý do trong unchecked_reason.", { unchecked: left });
    }
    const before = criteria.filter(c => input.results?.some(r => r.criterion_id === c.id)).map(c => ({ ...c }));
    const seen = applyResults(ctx, criteria, input.results);
    const missing = criteria.filter(c => c.status !== "dat" || !c.evidence?.trim());
    if (input.outcome === "xong" && missing.length) {
      throw new AioError("BAD_TRANSITION", `Hãy kiểm tra đạt và bổ sung bằng chứng cho: ${missing.map(c => c.text).join(", ")}.`,
        { missing });
    }
    const at = iso(ctx.now());
    ctx.db.prepare("UPDATE work SET status=?,next_step=NULL,waiting_for=NULL,closed_at=?,updated_at=?,revision=revision+1 WHERE id=?")
      .run(input.outcome, at, at, work.id);
    const note = "Đã đóng việc không có tiêu chí.";
    const reason = input.unchecked_reason?.trim();
    const body = [input.summary, !criteria.length && note, left.length && reason && `Đóng khi chưa kiểm đủ: ${reason}`]
      .filter(Boolean).join("\n");
    const checkpoint_id = checkpoint(ctx, work.id, { body });
    for (const body of input.lessons ?? []) {
      recordMemoryInTx(ctx, { kind: "bai_hoc", scope_work: work.id, label: work.label, body }, "workClose");
    }
    const closed = refresh(ctx, work.id);
    logEvent(ctx, "workClose", work.id, criteria.length ? input.outcome : `${input.outcome}_khong_co_tieu_chi`,
      { checkpoint_id, criteria: seen, before: previous(work, closed, seen.length ? before : undefined),
        unchecked: left, unchecked_reason: reason || undefined });
    const reminders = ctx.db.prepare("SELECT * FROM reminder WHERE work_id=? AND status!='huy' ORDER BY remind_at")
      .all(work.id).map(r => ({ ...r } as unknown as Reminder));
    const open_reminders = visibleReminders(ctx, reminders);
    return { work: closed, open_reminders, ...(!criteria.length && { note }) };
  });
  requireVisible(ctx, result.work.label);
  if (input.op_id) {
    workGet(ctx, result.work.id);
    result.open_reminders = visibleReminders(ctx, result.open_reminders);
  }
  return result;
}
