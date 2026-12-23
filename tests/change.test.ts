import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agendaGet } from "../src/assistant/agenda.ts";
import { quickChange, type ChangeInput } from "../src/assistant/change.ts";
import { noteCapture } from "../src/assistant/note.ts";
import { AioError } from "../src/core/errors.ts";
import { projectSave } from "../src/core/project.ts";
import type { Ctx } from "../src/core/types.ts";
import { workClose, workOpen, workUpdate } from "../src/core/work.ts";
import { ROUTES } from "../src/dashboard/api.ts";
import { as, LOCAL, makeCtx, PHONE } from "./helpers.ts";

const code = (c: string) => (e: unknown) => e instanceof AioError && e.code === c;
type Row = Record<string, unknown>;
const row = (ctx: Ctx, table: string, id: string) => ({ ...ctx.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) }) as Row;
const all = (ctx: Ctx, table: string) => ctx.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((r) => ({ ...r })) as Row[];
/** Everything a change may touch, to prove that nothing moved. */
const state = (ctx: Ctx) => JSON.stringify(["work", "criterion", "reminder", "note", "checkpoint"].map((t) => all(ctx, t)));
const change = (ctx: Ctx, target_id: string, action: ChangeInput["action"], o: Partial<ChangeInput> = {}) =>
  quickChange(ctx, { raw: "xong rồi em nhé", target_id, action, ...o });

const remind = (ctx: Ctx, text: string, remind_at = "2026-12-23T16:00") =>
  noteCapture(ctx, { raw: `nhắc ${text}`, reminder: { text, remind_at } });
const open = (ctx: Ctx, o: Partial<Parameters<typeof workOpen>[1]> = {}) =>
  workOpen(ctx, { title: "Nộp báo cáo thuế", goal: "Nộp đúng hạn", ...o }).work;
/** A work with one open reminder. */
function workWithReminder(ctx: Ctx, criteria: string[] = []) {
  const note = noteCapture(ctx, {
    raw: "mở việc thuế, nhắc anh gửi file", new_work: { title: "Nộp báo cáo thuế", said_clearly: true, due_at: "2026-12-25", next_step: "n" },
    reminder: { text: "Gửi file cho kế toán", remind_at: "2026-12-24T09:00" },
  });
  if (criteria.length) workUpdate(ctx, { work_id: note.work!.id, expected_revision: 1, criteria });
  return { work: note.work!, reminder: note.reminder!, note: note.note };
}

test("done closes a work without criteria, cancels its reminders and says so", () => {
  const ctx = makeCtx();
  const { work, reminder } = workWithReminder(ctx);
  const r = change(ctx, work.id, "xong", { raw: "xong vụ báo cáo thuế rồi em nhé" });
  assert.deepEqual(r.questions, []);
  assert.ok(r.change_id);
  assert.match(r.readback, /Đã đóng việc “Nộp báo cáo thuế”/);
  assert.match(r.readback, /Đã bỏ lời nhắc “Gửi file cho kế toán”/);
  assert.match(r.readback, /tắt trong app/);
  assert.equal(row(ctx, "work", work.id).status, "xong");
  assert.equal(row(ctx, "work", work.id).revision, 2);
  assert.ok(row(ctx, "work", work.id).closed_at);
  assert.equal(row(ctx, "reminder", reminder.id).status, "huy");
  assert.match(all(ctx, "checkpoint").at(-1)!.body as string, /Anh báo xong: xong vụ báo cáo thuế/);
  assert.equal(agendaGet(ctx, { range: "tat_ca" }).upcoming.length, 0);
  const events = JSON.stringify(ctx.db.prepare("SELECT detail FROM event WHERE tool='quick_change'").all());
  assert.doesNotMatch(events, /thuế|file|kế toán/);
});

test("unmet criteria are named and nothing changes until the user confirms", () => {
  const ctx = makeCtx({ client: PHONE });
  const { work, reminder } = workWithReminder(ctx, ["Đã ký số", "Đã gửi cơ quan thuế"]);
  const first = all(ctx, "criterion")[0]!;
  ctx.db.prepare("UPDATE criterion SET status='truot', evidence='chữ ký hết hạn' WHERE id=?").run(first.id as string);
  const before = state(ctx);
  const ask = change(ctx, work.id, "xong");
  assert.equal(ask.change_id, null);
  assert.match(ask.questions.join(), /Đã ký số.*Đã gửi cơ quan thuế/);
  assert.doesNotMatch(ask.readback, /Đã đóng/);
  assert.equal(state(ctx), before);

  const done = change(ctx, work.id, "xong", { confirm: true, raw: "ừ xong hết rồi" });
  assert.match(done.readback, /theo lời anh/);
  assert.equal(row(ctx, "work", work.id).status, "xong");
  const criteria = all(ctx, "criterion").filter((c) => c.req_version === row(ctx, "work", work.id).req_version);
  assert.ok(criteria.every((c) => c.status === "dat" && String(c.evidence).includes("Anh báo xong: ừ xong hết rồi")));
  assert.match(String(row(ctx, "criterion", first.id as string).evidence), /chữ ký hết hạn/, "earlier evidence is kept");

  const undo = change(ctx, done.change_id!, "hoan_tac", { raw: "nhầm, chưa xong" });
  assert.match(undo.readback, /Đã hoàn tác/);
  assert.equal(row(ctx, "work", work.id).status, "mo");
  assert.equal(row(ctx, "work", work.id).closed_at, null);
  assert.equal(row(ctx, "reminder", reminder.id).status, "da_nho");
  assert.equal(row(ctx, "criterion", first.id as string).status, "truot");
  assert.equal(row(ctx, "criterion", first.id as string).evidence, "chữ ký hết hạn");
  assert.equal(all(ctx, "criterion").filter((c) => c.evidence === null && c.status === "chua_kiem").length >= 1, true);
});

test("met criteria need no confirmation, and a candidate does", () => {
  const ctx = makeCtx();
  const work = open(ctx, { criteria: ["a"] });
  ctx.db.prepare("UPDATE criterion SET status='dat', evidence='đã xem'").run();
  assert.ok(change(ctx, work.id, "xong").change_id);
  assert.equal(all(ctx, "criterion")[0]!.evidence, "đã xem");

  const idea = open(ctx, { title: "Ý tưởng", candidate: true });
  const ask = change(ctx, idea.id, "xong");
  assert.equal(ask.change_id, null);
  assert.equal(ask.questions.length, 1);
  assert.ok(change(ctx, idea.id, "xong", { confirm: true }).change_id);
});

test("a hidden target and a missing one answer the same, and nothing moves", () => {
  const ctx = makeCtx();
  const { project } = projectSave(ctx, { name: "Khách Kín", label: "khach_hang" });
  const note = noteCapture(ctx, {
    raw: "ghi chú kín", project: project.id, new_work: { title: "Hợp đồng kín", said_clearly: true, due_at: "2026-12-25" },
    reminder: { text: "gọi khách kín", remind_at: "2026-12-24T09:00" },
  });
  const erp = open(ctx, { title: "Việc ERP kín", packs: ["erp"] });
  const made = change(ctx, note.work!.id, "doi_ngay", { due_at: "2026-12-26" });
  const phone = as(ctx, PHONE);
  const before = state(ctx);
  const message = (target: string, action: ChangeInput["action"]) => {
    try { change(phone, target, action, { due_at: "2026-12-30", project: "Khách Kín", confirm: true }); } catch (e) {
      assert.ok(code("NOT_FOUND")(e), String(e));
      return (e as AioError).message;
    }
    throw new Error(`${action} on ${target} was not refused`);
  };
  const missing = message("w_none", "xong");
  assert.equal(message(note.work!.id, "xong"), missing);
  assert.equal(message(erp.id, "huy"), missing);
  assert.equal(message(note.reminder!.id, "huy"), missing);
  assert.equal(message(note.note.id, "xong"), missing);
  assert.equal(message(made.change_id!, "hoan_tac"), message("chg_none", "hoan_tac"));
  assert.doesNotMatch(missing, /kín|Kín/);
  assert.equal(state(ctx), before);
});

test("undo refuses once the row moved on, and is harmless twice", () => {
  const ctx = makeCtx();
  const work = open(ctx, { due_at: "2026-12-25" });
  const moved = change(ctx, work.id, "doi_ngay", { due_at: "2026-12-28" });
  workUpdate(ctx, { work_id: work.id, expected_revision: 2, next_step: "gọi kế toán" });
  const before = state(ctx);
  const late = change(ctx, moved.change_id!, "hoan_tac");
  assert.match(late.readback, /đã đổi tiếp/);
  assert.equal(state(ctx), before);

  const again = change(ctx, work.id, "doi_ngay", { due_at: "2026-12-29" });
  assert.match(change(ctx, again.change_id!, "hoan_tac").readback, /Đã hoàn tác/);
  assert.equal(row(ctx, "work", work.id).due_at, "2026-12-28");
  const after = state(ctx);
  assert.match(change(ctx, again.change_id!, "hoan_tac").readback, /đã hoàn tác rồi/);
  assert.equal(state(ctx), after);

  // A reminder moved twice: the first move can no longer be taken back.
  const rem = remind(ctx, "gọi chị Lan").reminder!;
  const one = change(ctx, rem.id, "doi_ngay", { remind_at: "2026-12-24T09:00" });
  change(ctx, rem.id, "doi_ngay", { remind_at: "2026-12-25T09:00" });
  assert.match(change(ctx, one.change_id!, "hoan_tac").readback, /đã đổi tiếp/);
  assert.equal(row(ctx, "reminder", rem.id).remind_at, "2026-12-25T02:00:00.000Z");
});

test("undo does not ring a reminder again whose note was taken back since", () => {
  const ctx = makeCtx();
  const n = remind(ctx, "gọi thợ in");
  const done = change(ctx, n.reminder!.id, "xong");
  noteCapture(ctx, { raw: "bỏ ghi chú đó", undo_note_id: n.note.id });
  assert.match(change(ctx, done.change_id!, "hoan_tac").readback, /đã đổi tiếp/);
  assert.equal(row(ctx, "reminder", n.reminder!.id).status, "huy");
});

test("a replayed question is not refused because a hidden project's name is an ordinary word", () => {
  const ctx = makeCtx({ client: PHONE });
  projectSave(as(ctx, LOCAL), { name: "Anh", label: "khach_hang" });
  const work = open(ctx, { criteria: ["a"] });
  const input: ChangeInput = { op_id: "q1", raw: "xong rồi", target_id: work.id, action: "xong" };
  assert.deepEqual(quickChange(ctx, input), quickChange(ctx, input));
});

test("op_id replays the first answer without a second change, and re-checks who may see it", () => {
  const ctx = makeCtx({ client: PHONE });
  const { work } = workWithReminder(ctx);
  const input: ChangeInput = { op_id: "o1", raw: "xong rồi", target_id: work.id, action: "xong" };
  const first = quickChange(ctx, input);
  const after = state(ctx);
  ctx.clock.t += 600_000;
  assert.deepEqual(quickChange(ctx, input), first);
  assert.equal(state(ctx), after);
  assert.throws(() => quickChange(ctx, { ...input, action: "huy" }), code("OP_ID_REUSED"));
  ctx.db.prepare("UPDATE work SET label='khach_hang' WHERE id=?").run(work.id);
  assert.throws(() => quickChange(ctx, input), code("NOT_FOUND"));
});

test("two clients: the second sees the present state and either may undo", () => {
  const phone = makeCtx({ client: PHONE });
  const desk = as(phone, LOCAL);
  const work = open(desk);
  const done = change(phone, work.id, "xong", { op_id: "same" });
  const before = state(phone);
  const late = change(desk, work.id, "huy", { op_id: "same" });
  assert.equal(late.change_id, null);
  assert.match(late.readback, /đã xong/);
  assert.equal(state(phone), before);
  assert.match(change(desk, done.change_id!, "hoan_tac").readback, /Đã hoàn tác/);
  assert.equal(row(phone, "work", work.id).status, "mo");
  // Closed by the ordinary tool in between: quick change only reports it.
  workClose(desk, { work_id: work.id, expected_revision: 3, outcome: "huy", summary: "thôi" });
  assert.match(change(phone, work.id, "xong").readback, /đã hủy/);
  assert.match(change(phone, done.change_id!, "hoan_tac").readback, /đã hoàn tác rồi/);
});

test("a reminder without a work can be moved, cancelled and brought back", () => {
  const ctx = makeCtx({ client: PHONE });
  const rem = remind(ctx, "gọi điện cho chị Lan").reminder!;
  const before = state(ctx);
  for (const [o, question] of [
    [{ remind_at: "mai" }, /chưa đọc được/],
    [{ remind_at: "2026-12-24" }, /mấy giờ/],
    [{ remind_at: "2026-12-23T09:00" }, /đã qua/],
    [{}, /Dời .* sang/],
    [{ due_at: "2026-12-30" }, /Dời .* sang/],
  ] as [Partial<ChangeInput>, RegExp][]) {
    const r = change(ctx, rem.id, "doi_ngay", o);
    assert.equal(r.change_id, null);
    assert.match(r.questions.join(), question);
  }
  assert.equal(state(ctx), before);

  ctx.db.prepare("UPDATE reminder SET status='da_dat' WHERE id=?").run(rem.id);
  const moved = change(ctx, rem.id, "doi_ngay", { remind_at: "2026-12-28T08:30" });
  assert.match(moved.readback, /8h30 thứ Hai, 28\/12/);
  assert.match(moved.readback, /đặt lại/);
  assert.equal(row(ctx, "reminder", rem.id).status, "da_nho", "the alarm on the phone is for the old time");
  assert.equal(change(ctx, rem.id, "doi_ngay", { remind_at: "2026-12-28T08:30" }).change_id, null);

  const done = change(ctx, rem.id, "xong", { raw: "anh gọi rồi" });
  assert.match(done.readback, /xong lời nhắc “gọi điện cho chị Lan”/);
  assert.match(done.readback, /tắt trong app/);
  assert.equal(agendaGet(ctx, { range: "tat_ca" }).upcoming.length, 0);
  assert.equal(change(ctx, rem.id, "huy").change_id, null);
  change(ctx, done.change_id!, "hoan_tac");
  assert.equal(row(ctx, "reminder", rem.id).status, "da_nho");
  assert.throws(() => change(ctx, rem.id, "mo_lai"), code("INVALID"));
  assert.throws(() => change(ctx, rem.id, "gan_du_an"), code("INVALID"));
});

test("a work changes dates, is cancelled and is opened again", () => {
  const ctx = makeCtx();
  const work = open(ctx, { due_at: "2026-12-25" });
  assert.match(change(ctx, work.id, "doi_ngay", { remind_at: "2026-12-28T09:00" }).questions.join(), /hạn.*xem lại/i);
  assert.match(change(ctx, work.id, "doi_ngay", { due_at: "2026-12-28", review_at: "thứ hai" }).questions.join(), /chưa đọc được/);
  assert.equal(row(ctx, "work", work.id).due_at, "2026-12-25", "one bad date changes nothing");

  const moved = change(ctx, work.id, "doi_ngay", { due_at: "2026-12-28", review_at: "2026-12-26" });
  assert.match(moved.readback, /hạn thứ Hai, 28\/12.*xem lại thứ Bảy, 26\/12/);
  assert.deepEqual([row(ctx, "work", work.id).due_at, row(ctx, "work", work.id).review_at], ["2026-12-28", "2026-12-26"]);
  change(ctx, moved.change_id!, "hoan_tac");
  assert.deepEqual([row(ctx, "work", work.id).due_at, row(ctx, "work", work.id).review_at], ["2026-12-25", null]);
  const past = change(ctx, work.id, "doi_ngay", { due_at: "2026-12-20" });
  assert.ok(past.change_id);
  assert.match(past.questions.join(), /đã qua/);

  assert.match(change(ctx, work.id, "mo_lai").readback, /đang mở/);
  assert.match(change(ctx, work.id, "huy").readback, /Đã hủy việc/);
  assert.equal(change(ctx, work.id, "doi_ngay", { due_at: "2027-01-05" }).change_id, null);
  assert.match(change(ctx, work.id, "mo_lai", { raw: "làm lại đi" }).readback, /Đã mở lại/);
  assert.deepEqual([row(ctx, "work", work.id).status, row(ctx, "work", work.id).closed_at], ["mo", null]);
  assert.throws(() => change(ctx, work.id, "gan_du_an"), code("INVALID"));
  assert.throws(() => change(ctx, work.id, "xong", { raw: "  " }), code("INVALID"));
});

test("an inbox note is filed under a project and its reminder follows", () => {
  const ctx = makeCtx({ client: PHONE });
  const desk = as(ctx, LOCAL);
  const { project } = projectSave(desk, { name: "HocHat" });
  projectSave(desk, { name: "In Ấn" });
  projectSave(desk, { name: "In-Ấn" });
  const n = noteCapture(ctx, { raw: "làm mục nghe chậm", reminder: { text: "xem nghe chậm", remind_at: "2026-12-23T15:00" } });
  assert.equal(n.note.status, "hop_thu");
  const before = state(ctx);
  assert.match(change(ctx, n.note.id, "gan_du_an", { project: "inan" }).questions.join(), /In Ấn hay In-Ấn/);
  assert.match(change(ctx, n.note.id, "gan_du_an", { project: "không có" }).questions.join(), /Chưa thấy dự án/);
  assert.match(change(ctx, n.note.id, "gan_du_an").questions.join(), /dự án nào/i);
  assert.equal(state(ctx), before);

  const filed = change(ctx, n.note.id, "gan_du_an", { project: "hoc hat" });
  assert.match(filed.readback, /vào dự án HocHat/);
  assert.match(filed.readback, /xem nghe chậm/);
  assert.deepEqual([row(ctx, "note", n.note.id).status, row(ctx, "note", n.note.id).project_id], ["da_gan", project.id]);
  assert.equal(agendaGet(ctx, { project: project.id }).today[0]!.id, n.reminder!.id);
  assert.equal(agendaGet(ctx).inbox_count, 0);
  const again = change(ctx, n.note.id, "gan_du_an", { project: "In Ấn" });
  assert.equal(again.change_id, null);
  assert.match(again.readback, /đã xếp vào dự án HocHat/);

  change(ctx, filed.change_id!, "hoan_tac");
  assert.deepEqual([row(ctx, "note", n.note.id).status, row(ctx, "note", n.note.id).project_id], ["hop_thu", null]);

  const gone = change(ctx, n.note.id, "xong");
  assert.match(gone.readback, /ra khỏi hộp thư/);
  assert.match(gone.readback, /Lời nhắc.*vẫn giữ/);
  assert.deepEqual([row(ctx, "note", n.note.id).status, row(ctx, "note", n.note.id).project_id], ["da_gan", null]);
  assert.equal(row(ctx, "reminder", n.reminder!.id).status, "da_nho");
  assert.throws(() => change(ctx, n.note.id, "huy"), code("INVALID"));
});

test("filing under a customer project raises the note's label", () => {
  const ctx = makeCtx();
  projectSave(ctx, { name: "Khách", label: "khach_hang" });
  const n = noteCapture(ctx, { raw: "giá bán mới" });
  change(ctx, n.note.id, "gan_du_an", { project: "Khách" });
  assert.equal(row(ctx, "note", n.note.id).label, "khach_hang");
  assert.doesNotMatch(JSON.stringify(agendaGet(as(ctx, PHONE))), /giá bán/);
});

test("a secret in the sentence is masked where it is kept", () => {
  const ctx = makeCtx();
  const work = open(ctx, { criteria: ["a"] });
  change(ctx, work.id, "xong", { confirm: true, raw: "xong, mật khẩu là Abc12345 nhé" });
  assert.doesNotMatch(JSON.stringify(["criterion", "checkpoint", "search_fts", "event"].map((t) => ctx.db.prepare(`SELECT * FROM ${t}`).all())), /Abc12345/);
});

test("the console route marks done, asks about criteria and undoes", (t) => {
  const ctx = makeCtx();
  const work = open(ctx, { criteria: ["Đã ký số"] });
  // An empty folder as home: the route must never look at the real settings.
  const home = mkdtempSync(join(tmpdir(), "aio-change-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const app = { home, db: ctx.db, now: ctx.now, attach: {} as never };
  const post = (body: unknown) => ROUTES["POST /api/change"]!(app, new URLSearchParams(), body) as ReturnType<typeof quickChange>;
  const ask = post({ target_id: work.id, action: "xong" });
  assert.match(ask.questions.join(), /Đã ký số/);
  const done = post({ target_id: work.id, action: "xong", confirm: true });
  assert.equal(row(ctx, "work", work.id).status, "xong");
  post({ target_id: done.change_id, action: "hoan_tac" });
  assert.equal(row(ctx, "work", work.id).status, "mo");
  assert.throws(() => post({ target_id: work.id, action: "huy" }), code("INVALID"));
  assert.throws(() => post({ target_id: work.id, action: "xong", raw: "x" }), code("INVALID"));
});

test("quick closure clears the next step and wait, undo restores both", t => {
  const ctx = makeCtx();
  t.after(() => ctx.db.close());
  for (const action of ["xong", "huy"] as const) {
    const { id } = open(ctx, { next_step: "Gửi bản in" });
    workUpdate(ctx, { work_id: id, expected_revision: 1, status: "dang_cho", waiting_for: "Duyệt in", review_at: "2027-01-01" });
    const closed = change(ctx, id, action);
    assert.equal(row(ctx, "work", id).next_step, null);
    assert.equal(row(ctx, "work", id).waiting_for, null);
    change(ctx, closed.change_id!, "hoan_tac");
    assert.equal(row(ctx, "work", id).next_step, "Gửi bản in");
    assert.equal(row(ctx, "work", id).waiting_for, "Duyệt in");
  }
});
