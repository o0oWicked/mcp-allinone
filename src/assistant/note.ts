/**
 * Quick capture from a chat. The client AI has already read the sentence and passes fields;
 * nothing here parses language. The raw sentence is kept even when the fields are unusable.
 */
import { indexText, logEvent, mutate, newId } from "../core/db.ts";
import { AioError } from "../core/errors.ts";
import { canSee, maxLabel } from "../core/label.ts";
import { projectById, projectResolve } from "../core/project.ts";
import { fold, maskSecrets } from "../core/text.ts";
import { iso, parseWhen, sayWhen, whenEnd } from "../core/time.ts";
import { insertWork } from "../core/work.ts";
import type { Ctx, Label, Note, Pack, Project, Reminder, Work } from "../core/types.ts";

export interface NewWorkInput {
  title: string; goal?: string; next_step?: string; due_at?: string; review_at?: string; said_clearly: boolean;
}
export interface NoteInput {
  op_id?: string; raw: string; project?: string; work_id?: string; new_work?: NewWorkInput;
  reminder?: { text: string; remind_at: string; app?: string }; undo_note_id?: string;
}
export interface NoteResult { note: Note; work: Work | null; reminder: Reminder | null; readback: string; questions: string[] }

const DEDUPE_MS = 120_000;
const clean = (s: string | undefined | null): string => maskSecrets(String(s ?? "")).replace(/\s+/g, " ").trim();
const bare = (s: string): string => s.replace(/[.!?…\s]+$/u, "");

function loadWork(ctx: Ctx, id: string): Work | null {
  const row = ctx.db.prepare("SELECT * FROM work WHERE id=?").get(id) as (Omit<Work, "packs"> & { packs: string }) | undefined;
  return row ? { ...row, packs: JSON.parse(row.packs) as Pack[] } : null;
}
const loadNote = (ctx: Ctx, id: string): Note | null =>
  (ctx.db.prepare("SELECT * FROM note WHERE id=?").get(id) as Note | undefined) ?? null;
const remindersOf = (ctx: Ctx, noteId: string): Reminder[] =>
  ctx.db.prepare("SELECT * FROM reminder WHERE note_id=? ORDER BY created_at, id").all(noteId) as unknown as Reminder[];

/** A work or note is never less protected than its project, even if its own label lags behind. */
function effective(ctx: Ctx, row: { label: Label; project_id: string | null }): Label {
  const project = row.project_id ? projectById(ctx, row.project_id) : null;
  return maxLabel(row.label, project?.label ?? "cong_khai");
}
const noteLabel = (ctx: Ctx, note: Note, work: Work | null): Label =>
  maxLabel(effective(ctx, note), work ? effective(ctx, work) : "cong_khai");

export function noteCapture(ctx: Ctx, input: NoteInput): NoteResult {
  return mutate(ctx, "note_capture", input, () => (input.undo_note_id ? undo(ctx, input) : capture(ctx, input)));
}

/** Same client, same sentence, a moment ago: a retry or an answered question, not a second note. */
function recentTwin(ctx: Ctx, raw: string, input: NoteInput): Note | null {
  const now = ctx.now();
  const notes = ctx.db.prepare(`SELECT * FROM note WHERE client=? AND raw=? AND status<>'hoan_tac' AND created_at>=? AND created_at<=?
    ORDER BY created_at, id`).all(ctx.client.name, raw, iso(now - DEDUPE_MS), iso(now)) as unknown as Note[];
  const title = input.new_work && fold(clean(input.new_work.title));
  return notes.find((note) => {
    const work = note.work_id ? loadWork(ctx, note.work_id) : null;
    if (!canSee(ctx.client, noteLabel(ctx, note, work))) return false;
    // A short sentence such as "Kiểm tra lại" said about another work is a new note.
    return !work || (input.work_id ? work.id === input.work_id.trim() : !title || fold(work.title) === title);
  }) ?? null;
}

/** Stores what it can. On a repeat of a recent note it only fills what that note still lacks. */
function capture(ctx: Ctx, input: NoteInput): NoteResult {
  const raw = maskSecrets(String(input.raw ?? "").trim());
  if (!raw) throw new AioError("INVALID", "Chưa có nội dung để ghi. Gửi lại câu cần ghi trong raw.");
  const prior = input.op_id ? null : recentTwin(ctx, raw, input);
  const noteId = prior?.id ?? newId("note");

  const questions: string[] = [];
  let doubt = false; // anything unclear about where the note goes keeps it in the inbox
  const unsure = (q: string) => { doubt = true; questions.push(q); };
  const when = (value: string, what: string): string | null => {
    try { return parseWhen(value.trim()); } catch (e) {
      if (!(e instanceof AioError)) throw e;
      unsure(`${what} "${clean(value).slice(0, 40)}" chưa đọc được. Ngày giờ cụ thể là gì?`);
      return null;
    }
  };

  let project: Project | null = prior?.project_id ? projectById(ctx, prior.project_id) : null;
  let projectDoubt = false;
  const wanted = clean(input.project);
  if (wanted) {
    try {
      const found = projectResolve(ctx, wanted);
      if (project && found.id !== project.id) questions.push(`Ghi chú này đã gắn dự án ${project.name}; muốn đổi thì hoàn tác rồi ghi lại.`);
      else project = found;
    } catch (e) {
      if (!(e instanceof AioError)) throw e;
      projectDoubt = true;
      const names = (e.detail.candidates as { name: string }[] | undefined)?.map((c) => c.name);
      unsure(names ? `Dự án nào: ${names.join(" hay ")}?` : `Chưa thấy dự án "${wanted.slice(0, 60)}". Thuộc dự án nào?`);
    }
  }

  let work = prior?.work_id ? loadWork(ctx, prior.work_id) : null;
  let created = false;
  let attached = false;
  if (!work && input.work_id) {
    const found = loadWork(ctx, input.work_id.trim());
    // One message for missing and hidden, so a hidden work is not confirmed to exist.
    if (!found || !canSee(ctx.client, effective(ctx, found))) unsure("Không mở được việc đã chỉ định. Gắn vào việc nào?");
    else if (project && found.project_id && found.project_id !== project.id) {
      unsure("Việc đã chỉ định thuộc dự án khác. Gắn vào việc nào, dự án nào?");
      project = null;
    } else if (!projectDoubt) {
      work = found;
      attached = true;
      if (!project && found.project_id) project = projectById(ctx, found.project_id);
      if (found.status === "xong" || found.status === "huy") questions.push("Việc này đã đóng. Có cần mở lại không?");
    }
    if (input.new_work) questions.push("Đã chỉ định việc có sẵn nên không tạo việc mới.");
  } else if (!work && input.new_work) {
    const nw = input.new_work;
    const title = clean(nw.title);
    if (!title) unsure("Việc mới tên gì?");
    const due = nw.due_at ? when(nw.due_at, "Hạn") : null;
    const review = nw.review_at ? when(nw.review_at, "Ngày xem lại") : null;
    if (!doubt) {
      const next = clean(nw.next_step) || null;
      work = insertWork(ctx, {
        title, goal: clean(nw.goal) || title, candidate: nw.said_clearly !== true,
        ...(project && { project_id: project.id }), ...(next && { next_step: next }),
        ...(due && { due_at: due }), ...(review && { review_at: review }),
      });
      created = true;
      logEvent(ctx, "note_capture", work.id, "tao", { note_id: noteId, status: work.status });
      if (!due && !review) questions.push("Việc này chưa có ngày nào nên sẽ không tự hiện ra. Hạn hoặc ngày xem lại là ngày nào?");
      else if (!next && !review) questions.push("Bước tiếp theo là gì, hoặc khi nào xem lại việc này?");
      if (due && whenEnd(due) < ctx.now())
        questions.push(`Hạn ${sayWhen(due, ctx.now())} đã qua. Đúng ngày này không?`);
    }
  }

  let reminder = prior ? remindersOf(ctx, prior.id).find((r) => r.status !== "huy") ?? null : null;
  let wantedReminder: { text: string; remind_at: string; app: string | null } | null = null;
  if (input.reminder) {
    const text = clean(input.reminder.text);
    let at: string | null = null;
    if (reminder) {
      try { at = parseWhen(input.reminder.remind_at); } catch (e) { if (!(e instanceof AioError)) throw e; }
      if (at !== reminder.remind_at)
        questions.push(`Lời nhắc trước vẫn giữ ${sayWhen(reminder.remind_at, ctx.now())}; muốn đổi thì hoàn tác ghi chú rồi ghi lại.`);
    } else {
      at = when(String(input.reminder.remind_at ?? ""), "Giờ nhắc");
      if (at && at.length === 10) unsure(`Nhắc lúc mấy giờ ngày ${sayWhen(at, ctx.now())}?`);
      else if (at && Date.parse(at) <= ctx.now()) unsure(`Giờ nhắc ${sayWhen(at, ctx.now())} đã qua. Nhắc lúc nào?`);
      else if (!text) unsure("Nhắc về việc gì?");
      else if (at) wantedReminder = { text, remind_at: at, app: clean(input.reminder.app) || null };
    }
  }

  const changed = !prior || created || attached || !!wantedReminder || (project?.id ?? null) !== prior.project_id;
  const computed: Note["status"] = doubt ? "hop_thu" : work || project ? "da_gan" : "hop_thu";
  const note: Note = {
    id: noteId, raw, client: ctx.client.name, work_id: work?.id ?? null, project_id: project?.id ?? null,
    status: !prior ? computed : prior.status === "da_gan" || doubt || !changed ? prior.status : computed,
    label: maxLabel(prior?.label ?? "noi_bo", "noi_bo", project?.label ?? "noi_bo", work ? effective(ctx, work) : "noi_bo"),
    created_at: prior?.created_at ?? iso(ctx.now()),
  };

  if (!prior) {
    ctx.db.prepare("INSERT INTO note(id,raw,client,work_id,project_id,status,label,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(note.id, note.raw, note.client, note.work_id, note.project_id, note.status, note.label, note.created_at);
    indexText(ctx, "note", note.id, raw);
    logEvent(ctx, "note_capture", note.id, "tao", { status: note.status, work_id: note.work_id, project_id: note.project_id });
  } else if (changed) {
    ctx.db.prepare("UPDATE note SET work_id=?, project_id=?, status=?, label=? WHERE id=?")
      .run(note.work_id, note.project_id, note.status, note.label, note.id);
    if (note.work_id) ctx.db.prepare("UPDATE reminder SET work_id=? WHERE note_id=? AND work_id IS NULL").run(note.work_id, note.id);
    if (reminder && note.work_id && !reminder.work_id) reminder = { ...reminder, work_id: note.work_id };
    indexText(ctx, "note", note.id, raw);
    logEvent(ctx, "note_capture", note.id, "bo_sung", { status: note.status, work_id: note.work_id, project_id: note.project_id });
  }

  if (wantedReminder) {
    reminder = {
      id: newId("rem"), work_id: note.work_id, note_id: note.id, ...wantedReminder,
      status: "da_nho", created_at: iso(ctx.now()),
    };
    ctx.db.prepare("INSERT INTO reminder(id,work_id,note_id,text,remind_at,app,status,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(reminder.id, reminder.work_id, reminder.note_id, reminder.text, reminder.remind_at, reminder.app, reminder.status, reminder.created_at);
    logEvent(ctx, "note_capture", reminder.id, "tao", { note_id: note.id, work_id: note.work_id });
  }

  const said = [changed ? "Đã ghi." : "Câu này vừa ghi rồi, không ghi thêm."];
  if (created && work) said.push(`${work.status === "mo" ? "Việc mới" : "Việc chờ anh xác nhận"}: “${bare(work.title)}”.`);
  if (note.status === "hop_thu") said.push("Để trong hộp thư.");
  else if (!created && !reminder) said.push(work ? `Gắn vào việc “${bare(work.title)}”.` : `Gắn vào dự án ${project!.name}.`);
  if (reminder)
    said.push(`Nhắc ${sayWhen(reminder.remind_at, ctx.now())}: ${bare(reminder.text)}. Chuông do app trên điện thoại đặt.`);

  return { note, work, reminder, readback: said.join(" "), questions };
}

/** Marks, never deletes. Takes back only what this note itself created. */
function undo(ctx: Ctx, input: NoteInput): NoteResult {
  if (input.project || input.work_id || input.new_work || input.reminder)
    throw new AioError("INVALID", "Hoàn tác là lệnh riêng: chỉ gửi raw và undo_note_id, rồi ghi nội dung mới ở lần gọi sau.");
  const note = loadNote(ctx, input.undo_note_id!);
  if (!note) throw new AioError("NOT_FOUND", "Không thấy ghi chú cần hoàn tác. Dùng đúng mã note đã trả về khi ghi.");
  let work = note.work_id ? loadWork(ctx, note.work_id) : null;
  if (!canSee(ctx.client, noteLabel(ctx, note, work)))
    throw new AioError("FORBIDDEN", "Kênh này không được hoàn tác ghi chú đó. Làm trên máy.");

  const madeHere = !!work && !!ctx.db.prepare(
    "SELECT 1 FROM event WHERE object_id=? AND action='tao' AND json_extract(detail,'$.note_id')=?").get(work.id, note.id);
  const reminders = remindersOf(ctx, note.id);

  if (note.status === "hoan_tac") {
    return {
      note, work, reminder: reminders[0] ?? null,
      readback: "Ghi chú này đã hoàn tác trước đó, không đổi gì thêm.", questions: [],
    };
  }

  ctx.db.prepare("UPDATE note SET status='hoan_tac' WHERE id=?").run(note.id);
  indexText(ctx, "note", note.id, null);
  logEvent(ctx, "note_capture", note.id, "hoan_tac");
  const said = ["Đã hoàn tác ghi chú."];

  const live = reminders.filter((r) => r.status !== "huy");
  for (const r of live) {
    ctx.db.prepare("UPDATE reminder SET status='huy' WHERE id=?").run(r.id);
    logEvent(ctx, "note_capture", r.id, "huy", { note_id: note.id });
  }
  if (live.length) said.push("Đã hủy lời nhắc đã ghi; nếu app điện thoại đã đặt chuông thì cần tắt trong app.");

  if (work && madeHere && work.status !== "huy") {
    // Something else may have been hung on the work without bumping its revision.
    const used = ctx.db.prepare(`SELECT 1 WHERE
      EXISTS(SELECT 1 FROM note WHERE work_id=?1 AND id<>?2 AND status<>'hoan_tac')
      OR EXISTS(SELECT 1 FROM reminder WHERE work_id=?1 AND status<>'huy')
      OR EXISTS(SELECT 1 FROM memory WHERE scope_work=?1)
      OR EXISTS(SELECT 1 FROM checkpoint WHERE work_id=?1)
      OR EXISTS(SELECT 1 FROM session WHERE work_id=?1)`).get(work.id, note.id);
    if (work.revision === 1 && !used) {
      const at = iso(ctx.now());
      ctx.db.prepare("UPDATE work SET status='huy', revision=2, updated_at=?, closed_at=? WHERE id=?").run(at, at, work.id);
      work = { ...work, status: "huy", revision: 2, updated_at: at, closed_at: at };
      logEvent(ctx, "note_capture", work.id, "huy", { note_id: note.id });
      said.push(`Đã hủy việc “${bare(work.title)}” tạo từ ghi chú này.`);
    } else {
      said.push(`Việc “${bare(work.title)}” đã được dùng tiếp nên vẫn giữ nguyên.`);
    }
  }

  return {
    note: { ...note, status: "hoan_tac" }, work,
    reminder: reminders[0] ? { ...reminders[0], status: "huy" } : null,
    readback: said.join(" "), questions: [],
  };
}
