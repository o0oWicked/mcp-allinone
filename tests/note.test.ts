import assert from "node:assert/strict";
import { test } from "node:test";
import { noteCapture, type NoteInput } from "../src/assistant/note.ts";
import { AioError } from "../src/core/errors.ts";
import { projectSave } from "../src/core/project.ts";
import type { Ctx } from "../src/core/types.ts";
import { as, LOCAL, makeCtx, PHONE } from "./helpers.ts";

const code = (c: string) => (e: unknown) => e instanceof AioError && e.code === c;
const count = (ctx: Ctx, table: string) => (ctx.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n;
const status = (ctx: Ctx, table: string, id: string) => (ctx.db.prepare(`SELECT status FROM ${table} WHERE id=?`).get(id) as { status: string }).status;
const RAW = "mai chiều nhắc anh xem lại MucMay, note là còn phải kiểm tra xuất PDF";
const REMIND = { text: "xem lại MucMay", remind_at: "2026-12-24T14:00" };
function setup() {
  const ctx = makeCtx({ client: PHONE });
  projectSave(as(ctx, LOCAL), { name: "MucMay" });
  return ctx;
}

test("keeps the sentence, records the reminder and reads it back in one line", () => {
  const ctx = setup();
  const r = noteCapture(ctx, { raw: RAW, project: "muc may", reminder: REMIND });
  assert.equal(r.note.raw, RAW);
  assert.equal(r.note.status, "da_gan");
  assert.equal(r.reminder!.status, "da_nho");
  assert.equal(r.reminder!.remind_at, "2026-12-24T07:00:00.000Z");
  assert.equal(r.readback, "Đã ghi. Nhắc 14h thứ Năm, 24/12: xem lại MucMay. AIO không tự đổ chuông.");
  assert.deepEqual(r.questions, []);
  assert.equal(r.work, null);
});

test("a batch keeps valid times, fills gaps once and undoes every reminder", () => {
  const ctx = makeCtx();
  const raw = "mai họp, rà soát, gọi lại";
  const a = { text: "họp", remind_at: "2026-12-24T08:30" };
  const b = { text: "rà soát", remind_at: "chiều" };
  const c = { text: "gọi lại", remind_at: "2026-12-24T08:00" };
  const first = noteCapture(ctx, { raw, reminders: [a, b, c, a] });
  assert.deepEqual(first.reminders.map(r => r.text), [a.text, c.text]);
  assert.deepEqual(first.reminder, first.reminders[0]);
  assert.match(first.readback, /8h30.*họp.*8h .*gọi lại.*AIO không tự đổ chuông/);
  assert.equal(first.questions.length, 1);
  assert.match(first.questions[0]!, /rà soát/);
  ctx.clock.t += 120_000;
  const input = { raw, reminders: [a, { ...b, remind_at: "2026-12-24T14:00" }, c] };
  const fixed = noteCapture(ctx, input);
  assert.equal(fixed.note.id, first.note.id);
  assert.equal(fixed.reminders.length, 3);
  assert.deepEqual(noteCapture(ctx, input).reminders.map(r => r.id), fixed.reminders.map(r => r.id));
  assert.equal(count(ctx, "reminder"), 3);
  const undo = { raw: "bỏ", undo_note_id: first.note.id };
  assert.throws(() => noteCapture(ctx, { ...undo, reminders: [a] }), code("INVALID"));
  const undone = noteCapture(ctx, undo);
  assert.deepEqual(undone.reminders.map(r => r.status), ["huy", "huy", "huy"]);
  assert.deepEqual(noteCapture(ctx, undo).reminders, undone.reminders);
  for (const r of fixed.reminders) assert.equal(status(ctx, "reminder", r.id), "huy");
});

test("time hints ask without guessing, unless a date was recorded", () => {
  const ctx = makeCtx();
  for (const raw of ["8h30", "14:00", "MAI!", "mốt", "sáng", "chiều", "tối", "thứ hai", "ngày 2/3", "nhắc"]) {
    const r = noteCapture(ctx, { raw });
    assert.match(r.readback, /Chưa đặt lời nhắc nào\./);
    assert.match(r.questions.join(), /muốn.*nhắc.*giờ/i);
  }
  for (const raw of ["khuyến mãi", "thương mại", "tôi", "email", "thứctỉnh"]) {
    const r = noteCapture(ctx, { raw });
    assert.doesNotMatch(r.readback, /Chưa đặt/);
    assert.deepEqual(r.questions, []);
  }
  for (const key of ["due_at", "review_at"]) {
    const r = noteCapture(ctx, { raw: "mai " + key, new_work: { title: "việc", said_clearly: true, [key]: "2026-12-24" } });
    assert.doesNotMatch(r.readback, /Chưa đặt/);
  }
  assert.equal(count(ctx, "reminder"), 0);
});

test("secrets are masked everywhere and events carry no text", () => {
  const ctx = setup();
  const r = noteCapture(ctx, {
    raw: "mật khẩu là Abc12345 nhé", new_work: { title: "đổi password: Abc12345", said_clearly: true, next_step: "token=Abc12345" },
    reminder: { text: "pwd=Abc12345", remind_at: "2026-12-24T09:00" },
  });
  const stored = JSON.stringify([r, ...["note", "work", "reminder", "search_fts", "event"].map((t) => ctx.db.prepare(`SELECT * FROM ${t}`).all())]);
  assert.doesNotMatch(stored, /Abc12345/i);
  const events = JSON.stringify(ctx.db.prepare("SELECT detail FROM event").all());
  assert.doesNotMatch(events, /nhé|đổi/);
});

test("new work is open only when the user said it clearly, and asks for a date when none was given", () => {
  const ctx = setup();
  const clear = noteCapture(ctx, { raw: "a", project: "MucMay", new_work: { title: "Xuất PDF", said_clearly: true, next_step: "thử file mẫu", due_at: "2026-12-25" } });
  assert.equal(clear.work!.status, "mo");
  assert.equal(clear.work!.goal, "Xuất PDF");
  assert.equal(clear.work!.revision, 1);
  assert.equal(clear.note.work_id, clear.work!.id);
  assert.deepEqual(clear.questions, []);
  const vague = noteCapture(ctx, { raw: "b", new_work: { title: "Có lẽ làm in ấn", said_clearly: false } });
  assert.equal(vague.work!.status, "ung_vien");
  assert.equal(vague.questions.length, 1);
  assert.match(vague.questions[0]!, /chưa có ngày nào/);
  assert.match(vague.readback, /chờ anh xác nhận/);
  assert.equal(noteCapture(ctx, { raw: "c", new_work: { title: "Việc C", said_clearly: false, review_at: "2027-01-04" } }).questions.length, 0);
  assert.equal(count(ctx, "work"), 3);
  assert.equal(count(ctx, "search_fts") >= 6, true);
});

test("work and note take the project's label, never below noi_bo", () => {
  const ctx = makeCtx();
  projectSave(ctx, { name: "Khách", label: "khach_hang" });
  projectSave(ctx, { name: "Mở", label: "cong_khai" });
  const a = noteCapture(ctx, { raw: "a", project: "Khách", new_work: { title: "x", said_clearly: true } });
  assert.equal(a.work!.label, "khach_hang");
  assert.equal(a.note.label, "khach_hang");
  assert.equal(noteCapture(ctx, { raw: "b", project: "Mở", new_work: { title: "y", said_clearly: true } }).work!.label, "noi_bo");
});

test("anything doubtful goes to the inbox with a question and creates nothing doubtful", () => {
  const ctx = setup();
  projectSave(as(ctx, LOCAL), { name: "In Ấn" });
  projectSave(as(ctx, LOCAL), { name: "In-Ấn" });
  const work = { title: "x", said_clearly: true, next_step: "y" };
  const cases: [Omit<NoteInput, "raw">, RegExp][] = [
    [{ project: "Không có", new_work: work }, /Chưa thấy dự án/],
    [{ project: "inan", new_work: work }, /In Ấn hay In-Ấn/],
    [{ work_id: "work_none" }, /Không mở được việc/],
    [{ new_work: { ...work, due_at: "2026-02-30" } }, /Hạn .* chưa đọc được/],
    [{ new_work: { ...work, review_at: "tuần sau" } }, /Ngày xem lại .* chưa đọc được/],
    [{ new_work: { title: "  ", said_clearly: true } }, /tên gì/],
  ];
  cases.forEach(([input, question], i) => {
    const r = noteCapture(ctx, { raw: `câu ${i}`, ...input });
    assert.equal(r.note.status, "hop_thu", String(i));
    assert.equal(r.work, null, String(i));
    assert.match(r.questions.join(" "), question);
    assert.match(r.readback, /hộp thư/);
  });
  assert.equal(count(ctx, "note"), cases.length);
  assert.equal(count(ctx, "work"), 0);
  assert.throws(() => noteCapture(ctx, { raw: "   " }), code("INVALID"));
});

test("a reminder needs a time in the future, otherwise there is none and a question", () => {
  const ctx = setup();
  const bad = ["2026-12-24", "2026-12-23T09:59", "2026-12-23T10:00", "mai", "2026-13-01T10:00"];
  bad.forEach((remind_at, i) => {
    const r = noteCapture(ctx, { raw: `câu ${i}`, project: "MucMay", reminder: { text: "t", remind_at } });
    assert.equal(r.reminder, null, remind_at);
    assert.equal(r.note.status, "hop_thu", remind_at);
    assert.equal(r.questions.length, 1, remind_at);
    assert.doesNotMatch(r.readback, /Nhắc|Chuông/, remind_at);
  });
  assert.equal(noteCapture(ctx, { raw: "trống", reminder: { text: " ", remind_at: "2026-12-24T14:00" } }).reminder, null);
  assert.equal(count(ctx, "reminder"), 0);
  const ok = noteCapture(ctx, { raw: "kèm app", reminder: { ...REMIND, app: "ChatGPT" } });
  assert.equal(ok.reminder!.app, "ChatGPT");
  assert.doesNotMatch(ok.readback, /đã đặt/i);
});

test("an existing work is attached; mismatched and closed ones are questioned", () => {
  const ctx = setup();
  projectSave(as(ctx, LOCAL), { name: "Khác" });
  const work = noteCapture(ctx, { raw: "tạo", project: "MucMay", new_work: { title: "Xuất PDF", said_clearly: true, next_step: "n" } }).work!;
  const r = noteCapture(ctx, { raw: "còn kiểm tra font", work_id: work.id });
  assert.equal(r.note.work_id, work.id);
  assert.equal(r.note.project_id, work.project_id);
  assert.match(r.readback, /Gắn vào việc “Xuất PDF”/);
  const wrong = noteCapture(ctx, { raw: "lệch", project: "Khác", work_id: work.id });
  assert.equal(wrong.note.status, "hop_thu");
  assert.equal(wrong.note.work_id, null);
  const both = noteCapture(ctx, { raw: "cả hai", work_id: work.id, new_work: { title: "mới", said_clearly: true } });
  assert.equal(count(ctx, "work"), 1);
  assert.equal(both.note.work_id, work.id);
  ctx.db.prepare("UPDATE work SET status='xong'").run();
  assert.match(noteCapture(ctx, { raw: "sau khi đóng", work_id: work.id }).questions.join(), /đã đóng/);
});

test("the same sentence within two minutes returns the first note", () => {
  const ctx = setup();
  const input: NoteInput = { raw: RAW, project: "MucMay", reminder: REMIND };
  const first = noteCapture(ctx, input);
  ctx.clock.t += 119_000;
  const again = noteCapture(ctx, input);
  assert.equal(again.note.id, first.note.id);
  assert.equal(again.reminder!.id, first.reminder!.id);
  assert.match(again.readback, /không ghi thêm/);
  assert.equal(count(ctx, "note"), 1);
  assert.equal(count(ctx, "reminder"), 1);

  const moved = noteCapture(ctx, { ...input, reminder: { ...REMIND, remind_at: "2026-12-24T15:00" } });
  assert.match(moved.questions.join(), /vẫn giữ 14h/);
  assert.equal(moved.reminder!.id, first.reminder!.id);

  assert.notEqual(noteCapture(as(ctx, LOCAL), input).note.id, first.note.id, "another client is another note");
  ctx.clock.t += 2_000;
  assert.notEqual(noteCapture(ctx, input).note.id, first.note.id, "after two minutes it is a new note");
});

test("answering the question with the same sentence fills the first note, once", () => {
  const ctx = setup();
  const nw = { title: "Kiểm tra xuất PDF", said_clearly: true, next_step: "n" };
  const first = noteCapture(ctx, { raw: RAW, project: "Muc", new_work: nw, reminder: REMIND });
  assert.equal(first.note.status, "hop_thu");
  assert.ok(first.reminder, "a clear reminder is kept while the project is unknown");
  const fixed = noteCapture(ctx, { raw: RAW, project: "MucMay", new_work: nw, reminder: REMIND });
  assert.equal(fixed.note.id, first.note.id);
  assert.equal(fixed.note.status, "da_gan");
  assert.equal(fixed.reminder!.id, first.reminder!.id);
  assert.equal(fixed.reminder!.work_id, fixed.work!.id);
  noteCapture(ctx, { raw: RAW, project: "MucMay", new_work: nw, reminder: REMIND });
  assert.deepEqual([count(ctx, "note"), count(ctx, "work"), count(ctx, "reminder")], [1, 1, 1]);
});

test("op_id replays the first result, and a new op_id is a new note", () => {
  const ctx = setup();
  const a = noteCapture(ctx, { op_id: "1", raw: "x", reminder: REMIND });
  ctx.clock.t += 600_000;
  assert.deepEqual(noteCapture(ctx, { op_id: "1", raw: "x", reminder: REMIND }), a);
  assert.throws(() => noteCapture(ctx, { op_id: "1", raw: "y" }), code("OP_ID_REUSED"));
  noteCapture(ctx, { op_id: "2", raw: "x" });
  assert.equal(count(ctx, "note"), 2, "a new op_id is a deliberate second note");
});

test("undo marks the note, cancels its reminder and its untouched work, and is harmless twice", () => {
  const ctx = setup();
  const r = noteCapture(ctx, { raw: RAW, project: "MucMay", new_work: { title: "PDF", said_clearly: true }, reminder: REMIND });
  const u = noteCapture(ctx, { raw: "bỏ cái vừa rồi", undo_note_id: r.note.id });
  assert.equal(u.note.status, "hoan_tac");
  assert.equal(u.reminder!.status, "huy");
  assert.equal(u.work!.status, "huy");
  assert.match(u.readback, /cần tắt trong app/);
  assert.equal(status(ctx, "note", r.note.id), "hoan_tac");
  assert.equal(status(ctx, "work", r.work!.id), "huy");
  assert.deepEqual([count(ctx, "note"), count(ctx, "work"), count(ctx, "reminder")], [1, 1, 1], "nothing is deleted");
  const events = count(ctx, "event");
  const twice = noteCapture(ctx, { raw: "bỏ nữa", undo_note_id: r.note.id });
  assert.match(twice.readback, /đã hoàn tác trước đó/);
  assert.equal(count(ctx, "event"), events);
  assert.notEqual(noteCapture(ctx, { raw: RAW }).note.id, r.note.id, "saying it again after an undo is a new note");
});

test("undo keeps a work that was used since, or that the note did not create", () => {
  const ctx = setup();
  const nw = { title: "PDF", said_clearly: true, next_step: "n" };
  const edited = noteCapture(ctx, { raw: "a", new_work: nw });
  ctx.db.prepare("UPDATE work SET revision=2 WHERE id=?").run(edited.work!.id);
  const u = noteCapture(ctx, { raw: "u", undo_note_id: edited.note.id });
  assert.equal(u.work!.status, "mo");
  assert.match(u.readback, /vẫn giữ/);

  const shared = noteCapture(ctx, { raw: "b", new_work: nw });
  const added = noteCapture(ctx, { raw: "c", work_id: shared.work!.id });
  noteCapture(ctx, { raw: "u", undo_note_id: added.note.id });
  assert.equal(status(ctx, "work", shared.work!.id), "mo", "attaching does not own the work");
  noteCapture(ctx, { raw: "d", work_id: shared.work!.id });
  noteCapture(ctx, { raw: "u", undo_note_id: shared.note.id });
  assert.equal(status(ctx, "work", shared.work!.id), "mo", "another note now hangs on it");

  const resumed = noteCapture(ctx, { raw: "e", new_work: nw });
  ctx.db.prepare("INSERT INTO session(id,client,work_id,started_at,last_seen) VALUES('s9','codex-cli',?,'t','t')").run(resumed.work!.id);
  noteCapture(ctx, { raw: "u", undo_note_id: resumed.note.id });
  assert.equal(status(ctx, "work", resumed.work!.id), "mo", "a session picked it up");
});

test("undo refuses unknown, mixed and hidden requests", () => {
  const ctx = makeCtx();
  projectSave(ctx, { name: "Khách", label: "khach_hang" });
  const r = noteCapture(ctx, { raw: "bí mật khách", project: "Khách", new_work: { title: "Hợp đồng kín", said_clearly: true } });
  const phone = as(ctx, PHONE);
  assert.throws(() => noteCapture(phone, { raw: "u", undo_note_id: r.note.id }), (e) =>
    e instanceof AioError && e.code === "FORBIDDEN" && !/kín|bí mật|Khách/.test(e.message));
  assert.throws(() => noteCapture(ctx, { raw: "u", undo_note_id: "note_none" }), code("NOT_FOUND"));
  assert.throws(() => noteCapture(ctx, { raw: "u", undo_note_id: r.note.id, reminder: REMIND }), code("INVALID"));
  assert.equal(status(ctx, "note", r.note.id), "da_gan");
});

test("a phone client reaches no khach_hang project or work, and its sentence is still kept", () => {
  const ctx = makeCtx();
  projectSave(ctx, { name: "Khách Kín", label: "khach_hang" });
  const hidden = noteCapture(ctx, { raw: "a", project: "Khách Kín", new_work: { title: "Hợp đồng kín", said_clearly: true } });
  const phone = as(ctx, PHONE);
  for (const [i, input] of [{ work_id: hidden.work!.id }, { project: "Khách Kín" }].entries()) {
    const r = noteCapture(phone, { raw: `câu ${i}`, ...input });
    assert.equal(r.note.status, "hop_thu");
    assert.equal(r.note.work_id, null);
    assert.equal(r.note.project_id, null);
    assert.equal(r.work, null);
    assert.doesNotMatch(JSON.stringify(r), /Hợp đồng/);
  }
  const twin = noteCapture(phone, { raw: "a" });
  assert.notEqual(twin.note.id, hidden.note.id);
});

test("at 23:30 in Vietnam, 'tomorrow' and 'tonight' land on the right day", () => {
  const ctx = setup();
  ctx.clock.t = Date.parse("2026-12-23T16:30:00Z"); // 23:30 Wednesday in Vietnam
  const tomorrow = noteCapture(ctx, { raw: "mai", reminder: REMIND });
  assert.match(tomorrow.readback, /14h thứ Năm, 24\/12/);
  const tonight = noteCapture(ctx, { raw: "tí nữa", reminder: { text: "t", remind_at: "2026-12-23T23:45" } });
  assert.match(tonight.readback, /23h45 thứ Tư, 23\/12/);
  const dueToday = noteCapture(ctx, { raw: "hạn hôm nay", new_work: { title: "w", said_clearly: true, due_at: "2026-12-23", next_step: "n" } });
  assert.deepEqual(dueToday.questions, []);
  const past = noteCapture(ctx, { raw: "hạn cũ", new_work: { title: "v", said_clearly: true, due_at: "2026-12-22", next_step: "n" } });
  assert.match(past.questions.join(), /đã qua/);
});

test("the same short sentence about another work is a new note, and its retry is not", () => {
  const ctx = makeCtx();
  const say = (title: string) => noteCapture(ctx, { raw: "Kiểm tra lại", new_work: { title, said_clearly: true, due_at: "2026-12-25" } });
  const a = say("Việc A");
  const b = say("Việc B");
  assert.notEqual(b.note.id, a.note.id);
  assert.equal(b.work!.title, "Việc B");
  assert.equal(say("Việc B").note.id, b.note.id);
  assert.equal(noteCapture(ctx, { raw: "Kiểm tra lại", work_id: b.work!.id }).note.id, b.note.id);
  assert.equal(count(ctx, "work"), 2);
});
