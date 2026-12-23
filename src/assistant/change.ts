/**
 * Changes one thing from one sentence: done, cancelled, moved, reopened, filed, or taken back.
 * The client AI has already picked the target and the action; nothing here parses language.
 * The readback states only what was stored. The event keeps the previous values needed to undo the change.
 */
import { indexText, logEvent, mutate, newId } from "../core/db.ts";
import { AioError } from "../core/errors.ts";
import { unchecked } from "../core/jobs.ts";
import { canSee, maxLabel } from "../core/label.ts";
import { projectById, projectResolve } from "../core/project.ts";
import { fold, maskSecrets } from "../core/text.ts";
import { iso, parseWhen, sayWhen, vnDay, whenEnd } from "../core/time.ts";
import type { Criterion, Ctx, Label, Note, Project, Reminder, Work } from "../core/types.ts";

export type ChangeAction = "xong" | "huy" | "doi_ngay" | "mo_lai" | "gan_du_an" | "hoan_tac";
export interface ChangeInput {
  op_id?: string; raw: string; target_id: string; action: ChangeAction;
  due_at?: string; review_at?: string; remind_at?: string; project?: string; confirm?: boolean;
}
/** `change_id` is null when nothing was altered. */
export interface ChangeResult { readback: string; questions: string[]; change_id: string | null }

type Kind = "work" | "reminder" | "note";
type Table = Kind | "criterion" | "checkpoint";
type Values = Record<string, string | number | null>;
/** One altered row. A checkpoint is only ever added, so it has nothing to compare or restore. */
interface Delta { table: Table; id: string; before: Values; after: Values }

const ACTIONS: ChangeAction[] = ["xong", "huy", "doi_ngay", "mo_lai", "gan_du_an", "hoan_tac"];
/** One answer for missing and hidden, so a hidden item is not confirmed to exist. */
const gone = () => new AioError("NOT_FOUND", "Không mở được mục này. Lấy lại mã từ agenda_get, work_search hoặc lần đổi trước.");
const flat = (s: string, max = 60): string => {
  const line = s.replace(/[“”"]/g, "'").replace(/\s+/g, " ").trim().replace(/[.!?…\s]+$/u, "");
  return `“${line.length > max ? `${line.slice(0, max - 1)}…` : line}”`;
};
const none = (readback: string, questions: string[] = []): ChangeResult => ({ readback, questions, change_id: null });
const ask = (question: string): ChangeResult => none("Chưa đổi gì.", [question]);

const rowOf = <T>(ctx: Ctx, table: Table, id: string): T | null =>
  (ctx.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) as T | undefined) ?? null;
const openReminders = (ctx: Ctx, column: "work_id" | "note_id", id: string): Reminder[] =>
  ctx.db.prepare(`SELECT * FROM reminder WHERE ${column}=? AND status<>'huy' ORDER BY remind_at, id`).all(id) as unknown as Reminder[];

/** A row is never less protected than its project, its work or its note. Missing rows are not visible. */
function visible(ctx: Ctx, kind: Kind, id: string): boolean {
  const project = (pid: string | null): Label => (pid ? projectById(ctx, pid)?.label ?? "cong_khai" : "cong_khai");
  const label = (k: Kind, i: string): Label | null => {
    if (k === "reminder") {
      const r = rowOf<Reminder>(ctx, "reminder", i);
      if (!r) return null;
      return maxLabel("noi_bo", r.work_id ? label("work", r.work_id) ?? "khach_hang" : "noi_bo",
        r.note_id ? label("note", r.note_id) ?? "khach_hang" : "noi_bo");
    }
    if (k === "note") {
      const n = rowOf<Note>(ctx, "note", i);
      if (!n) return null;
      return maxLabel(n.label, project(n.project_id), n.work_id ? label("work", n.work_id) ?? "khach_hang" : "cong_khai");
    }
    const w = rowOf<Work & { packs: string }>(ctx, "work", i);
    if (!w) return null;
    return maxLabel(w.label, project(w.project_id), (JSON.parse(w.packs) as string[]).includes("erp") ? "khach_hang" : "cong_khai");
  };
  const found = label(kind, id);
  return !!found && canSee(ctx.client, maxLabel("noi_bo", found));
}

/** Writes `patch` and remembers what those columns held. Column names come only from this file. */
function set(ctx: Ctx, table: Table, id: string, patch: Values): Delta {
  const old = rowOf<Values>(ctx, table, id)!;
  write(ctx, table, id, patch);
  return { table, id, before: Object.fromEntries(Object.keys(patch).map((k) => [k, old[k] ?? null])), after: patch };
}
function write(ctx: Ctx, table: Table, id: string, patch: Values): void {
  const keys = Object.keys(patch);
  ctx.db.prepare(`UPDATE ${table} SET ${keys.map((k) => `${k}=?`).join(", ")} WHERE id=?`).run(...keys.map((k) => patch[k]!), id);
}
/** The revision is bumped like any other edit, and tells a later undo whether the work moved on. */
function setWork(ctx: Ctx, work: Work, patch: Values): Delta {
  const delta = set(ctx, "work", work.id, patch);
  write(ctx, "work", work.id, { revision: work.revision + 1, updated_at: iso(ctx.now()) });
  delta.after = { ...delta.after, revision: work.revision + 1 };
  return delta;
}
/** Earlier evidence stays in front; the event only needs to know where it ended. */
function passCriterion(ctx: Ctx, c: Criterion, said: string): Delta {
  const evidence = c.evidence ? `${c.evidence}\n${said}` : said;
  write(ctx, "criterion", c.id, { status: "dat", evidence });
  return { table: "criterion", id: c.id, before: { status: c.status, cut: c.evidence?.length ?? null }, after: { status: "dat", len: evidence.length } };
}
function addCheckpoint(ctx: Ctx, workId: string, body: string): Delta {
  const id = newId("moc");
  ctx.db.prepare("INSERT INTO checkpoint(id,work_id,body,unsure,client,created_at) VALUES(?,?,?,NULL,?,?)")
    .run(id, workId, body, ctx.client.name, iso(ctx.now()));
  return { table: "checkpoint", id, before: {}, after: {} };
}
/** The same words core/work.ts indexes for a work. */
function reindex(ctx: Ctx, workId: string): void {
  const w = rowOf<Work>(ctx, "work", workId)!;
  const criteria = ctx.db.prepare("SELECT text FROM criterion WHERE work_id=? AND req_version=? ORDER BY rowid")
    .all(workId, w.req_version) as { text: string }[];
  const points = ctx.db.prepare("SELECT body,unsure FROM checkpoint WHERE work_id=?").all(workId) as { body: string; unsure: string | null }[];
  indexText(ctx, "work", workId, [w.title, w.goal, w.next_step, w.waiting_for,
    ...criteria.map((c) => c.text), ...points.flatMap((c) => [c.body, c.unsure])].join(" "));
}

function changed(ctx: Ctx, target: string, action: ChangeAction, rows: Delta[], readback: string, questions: string[] = []): ChangeResult {
  const change_id = newId("chg");
  logEvent(ctx, "quick_change", target, action, { change_id, rows });
  return { readback, questions, change_id };
}

export function quickChange(ctx: Ctx, input: ChangeInput): ChangeResult {
  const result = mutate(ctx, "quick_change", input, () => apply(ctx, input));
  // A replayed answer may name things whose label was raised since.
  if (input.op_id) recheck(ctx, input, result);
  return result;
}

function apply(ctx: Ctx, input: ChangeInput): ChangeResult {
  const raw = maskSecrets(String(input.raw ?? "").trim());
  if (!raw) throw new AioError("INVALID", "Gửi nguyên văn câu anh nói trong raw.");
  if (!ACTIONS.includes(input.action)) throw new AioError("INVALID", `action phải là một trong: ${ACTIONS.join(", ")}.`);
  const id = String(input.target_id ?? "").trim();
  if (input.action === "hoan_tac") return undo(ctx, id);
  const kind = (["work", "reminder", "note"] as const).find((k) => rowOf(ctx, k, id));
  if (!kind || !visible(ctx, kind, id)) throw gone();
  if (kind === "work") return changeWork(ctx, input, rowOf<Work>(ctx, "work", id)!, raw);
  if (kind === "reminder") return changeReminder(ctx, input, rowOf<Reminder>(ctx, "reminder", id)!);
  return changeNote(ctx, input, rowOf<Note>(ctx, "note", id)!);
}

// ---------------------------------------------------------------- work

const closedWord = (s: string) => (s === "xong" ? "xong" : "hủy");
const sayReminders = (ctx: Ctx, list: Reminder[]) =>
  list.map((r) => `${flat(r.text)} (${sayWhen(r.remind_at, ctx.now())})`).join(", ");

function changeWork(ctx: Ctx, input: ChangeInput, work: Work, raw: string): ChangeResult {
  const { action } = input;
  if (action === "gan_du_an") throw new AioError("INVALID", "Chỉ ghi chú trong hộp thư mới xếp vào dự án được.");
  const name = flat(work.title);
  const closed = work.status === "xong" || work.status === "huy";
  const since = work.closed_at ? ` từ ${sayWhen(vnDay(Date.parse(work.closed_at)), ctx.now())}` : "";
  if (action === "doi_ngay") {
    if (closed) return none(`Việc ${name} đã ${closedWord(work.status)}${since}, không đổi ngày. Muốn làm tiếp thì mở lại trước.`);
    return moveWork(ctx, input, work);
  }
  if (action === "mo_lai") {
    if (!closed) return none(work.status === "ung_vien"
      ? `Việc ${name} còn chờ anh xác nhận, chưa đóng nên không cần mở lại.` : `Việc ${name} đang mở, không cần mở lại.`);
    const rows = [setWork(ctx, work, { status: "mo", closed_at: null }), addCheckpoint(ctx, work.id, `Anh mở lại: ${raw}`)];
    reindex(ctx, work.id);
    const dropped = ctx.db.prepare("SELECT id FROM reminder WHERE work_id=? AND status='huy'").all(work.id) as { id: string }[];
    return changed(ctx, work.id, action, rows, `Đã mở lại việc ${name}.`
      + (dropped.some((r) => visible(ctx, "reminder", r.id)) ? " Lời nhắc đã bỏ trước đó không tự bật lại." : ""));
  }

  if (closed) return none(`Việc ${name} đã ${closedWord(work.status)}${since}, không đổi gì.`);
  const unmet = action !== "xong" ? [] : (ctx.db.prepare("SELECT * FROM criterion WHERE work_id=? AND req_version=? ORDER BY rowid")
    .all(work.id, work.req_version) as unknown as Criterion[]).filter((c) => c.status !== "dat" || !c.evidence?.trim());
  if (action === "xong" && !input.confirm) {
    const questions = [
      ...(work.status === "ung_vien" ? [`Việc ${name} còn chờ anh xác nhận có làm. Anh làm xong thật rồi không?`] : []),
      ...(unmet.length ? [`Việc ${name} còn tiêu chí chưa kiểm đạt: ${unmet.map((c) => flat(c.text)).join(", ")}. Anh xác nhận là xong hết không?`] : []),
    ];
    if (questions.length) return none("Chưa đóng việc, chưa đổi gì.", questions);
  }

  const rows = unmet.map((c) => passCriterion(ctx, c, `Anh báo xong: ${raw}`));
  rows.push(setWork(ctx, work, { status: action, closed_at: iso(ctx.now()), next_step: null, waiting_for: null }));
  const all = openReminders(ctx, "work_id", work.id);
  const mine = all.filter((r) => visible(ctx, "reminder", r.id));
  for (const r of mine) rows.push(set(ctx, "reminder", r.id, { status: "huy" }));
  rows.push(addCheckpoint(ctx, work.id, `${action === "xong" ? "Anh báo xong" : "Anh báo hủy"}: ${raw}`));
  reindex(ctx, work.id);

  const said = [action === "xong" ? `Đã đóng việc ${name} là xong, theo lời anh.` : `Đã hủy việc ${name}.`];
  const left = action === "xong" ? unchecked(ctx, work.id) : [];
  if (left.length) said.push(`Chưa kiểm đạt sau lần sửa cuối: ${left.join(", ")}.`);
  if (unmet.length) said.push(`${unmet.length} tiêu chí ghi là đạt dựa trên câu anh nói, chưa kiểm độc lập.`);
  if (mine.length) said.push(`Đã bỏ lời nhắc ${sayReminders(ctx, mine)}. Nếu app điện thoại đã đặt chuông thì cần tắt trong app.`);
  if (all.length > mine.length) said.push(`Còn ${all.length - mine.length} lời nhắc kênh này không được xem, vẫn giữ nguyên.`);
  return changed(ctx, work.id, action, rows, said.join(" "));
}

/** Reads a date from the client, or explains what is wrong with it. */
function when(value: string, what: string): { at: string } | { question: string } {
  try { return { at: parseWhen(String(value).trim()) }; } catch (e) {
    if (!(e instanceof AioError)) throw e;
    return { question: `${what} "${maskSecrets(String(value)).slice(0, 40)}" chưa đọc được. Ngày giờ cụ thể là gì?` };
  }
}

function moveWork(ctx: Ctx, input: ChangeInput, work: Work): ChangeResult {
  const name = flat(work.title);
  if (!input.due_at && !input.review_at) return ask(`Việc ${name}: đổi hạn hay ngày xem lại, sang ngày nào?`);
  const patch: Values = {};
  const said: string[] = [];
  const questions: string[] = [];
  for (const [field, what] of [["due_at", "Hạn"], ["review_at", "Ngày xem lại"]] as const) {
    if (!input[field]) continue;
    const read = when(input[field], what);
    if ("question" in read) { questions.push(read.question); continue; }
    if (read.at === work[field]) continue;
    patch[field] = read.at;
    said.push(`${what.toLowerCase()} ${sayWhen(read.at, ctx.now())}${work[field] ? ` (trước: ${sayWhen(work[field], ctx.now())})` : ""}`);
  }
  // One unreadable date leaves the whole request undone.
  if (questions.length) return none("Chưa đổi gì.", questions);
  if (!said.length) return none(`Việc ${name} đang đúng ngày đó rồi, không đổi gì.`);
  const rows = [setWork(ctx, work, patch)];
  reindex(ctx, work.id);
  if (typeof patch.due_at === "string" && whenEnd(patch.due_at) < ctx.now())
    questions.push(`Hạn ${sayWhen(patch.due_at, ctx.now())} đã qua. Đúng ngày này không?`);
  const kept = openReminders(ctx, "work_id", work.id).filter((r) => visible(ctx, "reminder", r.id));
  return changed(ctx, work.id, "doi_ngay", rows,
    `Đã đổi việc ${name}: ${said.join(", ")}.${kept.length ? ` Lời nhắc ${sayReminders(ctx, kept)} vẫn giữ giờ cũ.` : ""}`, questions);
}

// ---------------------------------------------------------------- reminder

function changeReminder(ctx: Ctx, input: ChangeInput, r: Reminder): ChangeResult {
  const { action } = input;
  if (action !== "xong" && action !== "huy" && action !== "doi_ngay")
    throw new AioError("INVALID", "Lời nhắc chỉ xong, bỏ hoặc dời giờ. Bỏ nhầm thì dùng hoan_tac với change_id.");
  const name = flat(r.text);
  if (r.status === "huy") return none(`Lời nhắc ${name} đã bỏ hoặc xong trước đó, không đổi gì.`);
  if (action !== "doi_ngay") {
    const rows = [set(ctx, "reminder", r.id, { status: "huy" })];
    return changed(ctx, r.id, action, rows,
      `${action === "xong" ? "Đã đánh dấu xong lời nhắc" : "Đã bỏ lời nhắc"} ${name} (${sayWhen(r.remind_at, ctx.now())}). `
      + "Chuông trên điện thoại là việc riêng: nếu app đã đặt thì tắt trong app.");
  }
  if (!input.remind_at) return ask(`Dời lời nhắc ${name} sang lúc nào?`);
  const read = when(input.remind_at, "Giờ nhắc");
  if ("question" in read) return ask(read.question);
  if (read.at.length === 10) return ask(`Nhắc lúc mấy giờ ngày ${sayWhen(read.at, ctx.now())}?`);
  if (Date.parse(read.at) <= ctx.now()) return ask(`Giờ nhắc ${sayWhen(read.at, ctx.now())} đã qua. Nhắc lúc nào?`);
  if (read.at === r.remind_at) return none(`Lời nhắc ${name} đang đúng giờ đó rồi, không đổi gì.`);
  // An alarm the phone already set is for the old time.
  const rows = [set(ctx, "reminder", r.id, { remind_at: read.at, status: "da_nho" })];
  return changed(ctx, r.id, action, rows,
    `Đã dời lời nhắc ${name} sang ${sayWhen(read.at, ctx.now())}. Chuông cũ trên điện thoại không tự đổi, cần đặt lại trong app.`);
}

// ---------------------------------------------------------------- note

function changeNote(ctx: Ctx, input: ChangeInput, note: Note): ChangeResult {
  const { action } = input;
  if (action !== "xong" && action !== "gan_du_an")
    throw new AioError("INVALID", "Ghi chú chỉ xếp vào dự án hoặc đánh dấu xong. Muốn bỏ hẳn thì dùng note_capture với undo_note_id.");
  if (note.status === "hoan_tac") return none("Ghi chú này đã hoàn tác trước đó, không đổi gì.");
  const work = note.work_id ? rowOf<Work>(ctx, "work", note.work_id) : null;
  if (note.status === "da_gan") {
    const project = note.project_id ? projectById(ctx, note.project_id) : null;
    const where = project ? `đã xếp vào dự án ${project.name}` : work ? `đã gắn vào việc ${flat(work.title)}` : "đã ra khỏi hộp thư";
    return none(`Ghi chú này ${where}, không đổi gì.`);
  }
  const reminders = openReminders(ctx, "note_id", note.id).filter((r) => visible(ctx, "reminder", r.id));
  if (action === "xong") {
    const rows = [set(ctx, "note", note.id, { status: "da_gan" })];
    return changed(ctx, note.id, action, rows, "Đã đưa ghi chú ra khỏi hộp thư."
      + (reminders.length ? ` Lời nhắc ${sayReminders(ctx, reminders)} vẫn giữ.` : ""));
  }

  const wanted = String(input.project ?? "").trim();
  if (!wanted) return ask("Xếp ghi chú vào dự án nào?");
  let project: Project;
  try { project = projectResolve(ctx, wanted); } catch (e) {
    if (!(e instanceof AioError)) throw e;
    const names = (e.detail.candidates as { name: string }[] | undefined)?.map((c) => c.name);
    return ask(names ? `Dự án nào: ${names.join(" hay ")}?` : `Chưa thấy dự án "${maskSecrets(wanted).slice(0, 60)}". Thuộc dự án nào?`);
  }
  if (work?.project_id && work.project_id !== project.id)
    return ask(`Ghi chú này gắn với việc ${flat(work.title)} thuộc dự án khác. Xếp vào dự án nào?`);
  const rows = [set(ctx, "note", note.id, { project_id: project.id, status: "da_gan", label: maxLabel(note.label, project.label) })];
  return changed(ctx, note.id, action, rows, `Đã xếp ghi chú vào dự án ${project.name}.`
    + (reminders.length ? ` Lời nhắc ${sayReminders(ctx, reminders)} đi theo dự án.` : ""));
}

// ---------------------------------------------------------------- undo

interface Change { object_id: string; rows: Delta[] }
function findChange(ctx: Ctx, changeId: string): Change | null {
  const e = ctx.db.prepare("SELECT object_id, detail FROM event WHERE tool='quick_change' AND json_extract(detail,'$.change_id')=?")
    .get(changeId) as { object_id: string; detail: string } | undefined;
  return e ? { object_id: e.object_id, rows: (JSON.parse(e.detail) as { rows: Delta[] }).rows } : null;
}
const seesAll = (ctx: Ctx, rows: Delta[]) =>
  rows.every((d) => d.table === "criterion" || d.table === "checkpoint" || visible(ctx, d.table, d.id));

/** True while the row still holds exactly what that change wrote. */
function untouched(ctx: Ctx, d: Delta): boolean {
  if (d.table === "checkpoint") return true;
  const now = rowOf<Values>(ctx, d.table, d.id);
  if (!now) return false;
  // A reminder whose note was taken back since must not come alive again.
  if (d.table === "reminder" && now.note_id && rowOf<Note>(ctx, "note", String(now.note_id))?.status === "hoan_tac") return false;
  return Object.entries(d.after).every(([k, v]) => (k === "len" ? String(now.evidence ?? "").length : now[k]) === v);
}

function undo(ctx: Ctx, changeId: string): ChangeResult {
  const change = findChange(ctx, changeId);
  if (!change || !seesAll(ctx, change.rows)) throw gone();
  if (ctx.db.prepare("SELECT 1 FROM event WHERE tool='quick_change' AND json_extract(detail,'$.undoes')=?").get(changeId))
    return none("Lần đổi này đã hoàn tác rồi, không đổi gì thêm.");
  if (!change.rows.every((d) => untouched(ctx, d)))
    return none("Mục này đã đổi tiếp sau lần đó nên không hoàn tác được, chưa đổi gì. Xem trạng thái hiện tại rồi đổi trực tiếp.");

  const said: string[] = [];
  let alarms = false;
  let workId: string | null = null;
  for (const d of change.rows) {
    if (d.table === "checkpoint") ctx.db.prepare("DELETE FROM checkpoint WHERE id=?").run(d.id);
    else if (d.table === "criterion") {
      const { evidence } = rowOf<Criterion>(ctx, "criterion", d.id)!;
      const cut = d.before.cut as number | null;
      write(ctx, "criterion", d.id, { status: d.before.status!, evidence: cut === null ? null : evidence!.slice(0, cut) });
    } else if (d.table === "work") {
      workId = d.id;
      const current = rowOf<Work>(ctx, "work", d.id)!;
      write(ctx, "work", d.id, { ...d.before, revision: current.revision + 1, updated_at: iso(ctx.now()) });
      const w = rowOf<Work>(ctx, "work", d.id)!;
      const state = w.status === "xong" || w.status === "huy" ? `đã ${closedWord(w.status)}` : "đang mở";
      const dates = [w.due_at && `hạn ${sayWhen(w.due_at, ctx.now())}`, w.review_at && `xem lại ${sayWhen(w.review_at, ctx.now())}`]
        .filter(Boolean).join(", ");
      said.push(`Việc ${flat(w.title)} trở lại ${state}${dates ? `, ${dates}` : ""}.`);
    } else if (d.table === "reminder") {
      write(ctx, "reminder", d.id, d.before);
      const r = rowOf<Reminder>(ctx, "reminder", d.id)!;
      alarms = true;
      said.push(r.status === "huy" ? `Lời nhắc ${flat(r.text)} trở lại đã bỏ.` : `Lời nhắc ${sayReminders(ctx, [r])} đang bật lại.`);
    } else {
      write(ctx, "note", d.id, d.before);
      said.push(rowOf<Note>(ctx, "note", d.id)!.status === "hop_thu" ? "Ghi chú trở lại hộp thư." : "Ghi chú trở lại như trước.");
    }
  }
  if (workId) reindex(ctx, workId);
  if (alarms) said.push("Chuông trên điện thoại không tự đổi theo, cần kiểm lại trong app.");
  logEvent(ctx, "quick_change", change.object_id, "hoan_tac", { undoes: changeId });
  return none(`Đã hoàn tác. ${said.join(" ")}`);
}

/** Everything the answer can name must still be visible to whoever asks for it again. */
function recheck(ctx: Ctx, input: ChangeInput, result: ChangeResult): void {
  const id = String(input.target_id ?? "").trim();
  const change = findChange(ctx, input.action === "hoan_tac" ? id : result.change_id ?? "");
  const kind = (["work", "reminder", "note"] as const).find((k) => rowOf(ctx, k, id));
  if ((change && !seesAll(ctx, change.rows)) || (kind && !visible(ctx, kind, id))) throw gone();
  // A question about an ambiguous project may list one that was visible then and is not now.
  // Only that question carries names; a project called "Anh" must not match ordinary wording.
  const asked = fold(result.questions.filter((q) => q.startsWith("Dự án nào:")).join(" "));
  const typed = fold(`${input.raw} ${input.project ?? ""}`);
  const projects = ctx.db.prepare("SELECT name,label FROM project").all() as { name: string; label: Label }[];
  if (projects.some((p) => !canSee(ctx.client, p.label) && asked.includes(fold(p.name)) && !typed.includes(fold(p.name)))) throw gone();
}
