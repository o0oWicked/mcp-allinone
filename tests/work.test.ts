import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { noteCapture } from "../src/assistant/note.ts";
import { AioError } from "../src/core/errors.ts";
import { memorySearch } from "../src/core/memory.ts";
import { workClose, workGet, workOpen, workSearch, workUpdate } from "../src/core/work.ts";
import { as, LOCAL, makeCtx } from "./helpers.ts";

const basic = { title: "Xuất hóa đơn", goal: "Tạo bản in" };
const bad = { code: "BAD_TRANSITION" };

test("open, resume, similar, session binding, search, replay and failed validation", () => {
  const ctx = makeCtx();
  assert.throws(() => workOpen(ctx, { goal: basic.goal }), { code: "INVALID" });
  assert.throws(() => workOpen(ctx, { ...basic, criteria: [" "] }), { code: "INVALID" });
  assert.equal(workSearch(ctx, {}).items.length, 0);
  const input = { ...basic, op_id: "open", due_at: "2026-12-25T15:00" };
  const first = workOpen(ctx, input);
  assert.equal(first.work.due_at, "2026-12-25T08:00:00.000Z");
  assert.deepEqual(workOpen(ctx, input), first);
  assert.throws(() => workOpen(ctx, { ...input, title: "Khác" }), { code: "OP_ID_REUSED" });
  const second = workOpen(ctx, { title: "Xuat hoa don PDF", goal: "Tải xuống" });
  assert.deepEqual(second.similar.map(s => s.id), [first.work.id]);
  assert.notEqual(second.work.id, first.work.id);
  const work_id = first.work.id;
  assert.equal(workOpen(ctx, { work_id }).created, false);
  assert.equal(ctx.db.prepare("SELECT work_id FROM session WHERE id=?").get("s1")?.work_id, work_id);
  assert.equal(workSearch(ctx, { query: "hoa don", limit: 1 }).omitted_count, 1);
  const update = { op_id: "edit", work_id, expected_revision: 1, title: "In phiếu", due_at: null };
  const edited = workUpdate(ctx, update);
  assert.deepEqual(workUpdate(ctx, update), edited);
  assert.equal(edited.work.due_at, null);
  assert.equal(workSearch(ctx, { query: "hoa don" }).items.length, 1);
  assert.equal(workSearch(ctx, { query: "phieu" }).items[0]?.id, work_id);
  assert.equal(ctx.db.prepare("SELECT count(*) n FROM event WHERE object_id=?").get(work_id)?.n, 3);
});

test("candidate, all open transitions and required fields are checked on the resulting state", () => {
  const ctx = makeCtx();
  const work_id = workOpen(ctx, { ...basic, candidate: true }).work.id;
  const edit = (patch: Partial<Parameters<typeof workUpdate>[1]>) =>
    workUpdate(ctx, { work_id, expected_revision: workGet(ctx, work_id).work.revision, ...patch }).work;
  assert.throws(() => edit({ status: "dang_lam", holder: "A" }), bad);
  assert.throws(() => workClose(ctx, { work_id, expected_revision: 1, outcome: "xong", summary: "OK" }), bad);
  assert.equal(edit({ status: "mo" }).revision, 2);
  for (const status of ["ung_vien", "xong", "huy"] as const) assert.throws(() => edit({ status }), bad);
  assert.throws(() => edit({ status: "dang_lam", holder: " " }), { ...bad, message: /holder/ });
  assert.throws(() => edit({ status: "dang_cho", waiting_for: "A" }), { ...bad, message: /review_at/ });
  assert.throws(() => edit({ status: "dang_cho", waiting_for: "A", review_at: " " }), { ...bad, message: /review_at/ });
  assert.throws(() => edit({ status: "dang_cho", review_at: "2027-01-01" }), { ...bad, message: /waiting_for/ });
  assert.equal(edit({ status: "dang_lam" }).holder, ctx.client.name);
  assert.equal(edit({ status: "dang_lam", holder: "A" }).holder, "A");
  assert.throws(() => edit({ holder: null }), bad);
  edit({ status: "dang_cho", waiting_for: "phản hồi", review_at: "2027-01-01" });
  assert.throws(() => edit({ review_at: null }), bad);
  assert.throws(() => edit({ waiting_for: null }), bad);
  assert.equal(edit({ status: "dang_lam" }).waiting_for, null);
  assert.equal(edit({ status: "mo" }).status, "mo");
  assert.throws(() => edit({ status: "dang_cho" }), bad);
  assert.equal(edit({ status: "dang_cho", waiting_for: "giấy" }).status, "dang_cho");
  assert.equal(edit({ status: "mo" }).waiting_for, null);
});

test("cancel needs a reason, reopen either terminal state only with a checkpoint, flag no criteria", () => {
  const ctx = makeCtx();
  for (const outcome of ["huy", "xong"] as const) {
    const work_id = workOpen(ctx, { ...basic, candidate: outcome === "huy" }).work.id;
    const input = { work_id, expected_revision: 1, outcome, summary: "Đổi kế hoạch" };
    assert.throws(() => workClose(ctx, { ...input, summary: " " }), bad);
    const closed = workClose(ctx, input);
    assert.equal(closed.work.status, outcome);
    assert.ok(closed.work.closed_at);
    assert.match(closed.note!, /không có tiêu chí/);
    assert.match(String(ctx.db.prepare("SELECT body FROM checkpoint WHERE work_id=?").get(work_id)?.body), /Đổi kế hoạch.*\n.*không có tiêu chí/);
    assert.match(String(ctx.db.prepare("SELECT action FROM event WHERE object_id=? ORDER BY id DESC").get(work_id)?.action), /khong_co_tieu_chi/);
    const retry = { work_id, expected_revision: 2, status: "mo" as const };
    assert.throws(() => workUpdate(ctx, retry), { ...bad, message: /checkpoint/ });
    assert.throws(() => workUpdate(ctx, { ...retry, status: "dang_lam", checkpoint: { body: "Sửa" } }), bad);
    assert.throws(() => workUpdate(ctx, { ...retry, checkpoint: { body: " " } }), bad);
    assert.equal(workUpdate(ctx, { ...retry, checkpoint: { body: "Phát sinh yêu cầu" } }).work.closed_at, null);
  }
});

test("close lists all failures atomically, stores lessons once and invalidates kept evidence on goal change", () => {
  const ctx = makeCtx();
  const work_id = workOpen(ctx, { ...basic, criteria: ["Màu", "Độ nét", "Chữ ký"] }).work.id;
  const [a, b, c] = workGet(ctx, work_id).criteria.map(x => x.id) as [string, string, string];
  const input = { work_id, expected_revision: 1, outcome: "xong", summary: "Đã bàn giao", op_id: "close" } as const;
  assert.throws(() => workClose(ctx, { ...input, results: [
    { criterion_id: a, status: "dat", evidence: "  " }, { criterion_id: b, status: "truot", evidence: "Mờ" },
  ] }), { ...bad, message: /Màu.*Độ nét.*Chữ ký/ });
  assert.ok(workGet(ctx, work_id).criteria.every(c => c.status === "chua_kiem"));
  const success = { ...input, results: [a, b, c].map(criterion_id => ({ criterion_id, status: "dat" as const, evidence: "Bản in" })),
    lessons: ["In thử trước"] };
  assert.deepEqual(workClose(ctx, success), workClose(ctx, success));
  const lessons = memorySearch(ctx, { work_id }).items;
  assert.deepEqual(lessons.map(m => [m.body, m.kind, m.status, m.said_by]), [["In thử trước", "bai_hoc", "ung_vien", "ai"]]);
  workUpdate(ctx, { work_id, expected_revision: 2, status: "mo", checkpoint: { body: "Bổ sung" } });
  const changed = workUpdate(ctx, { work_id, expected_revision: 3, criteria: ["Màu", "Số trang"] });
  assert.equal(changed.work.req_version, 2);
  assert.equal(workGet(ctx, work_id).criteria[0]?.evidence, "Bản in");
  const next = workUpdate(ctx, { work_id, expected_revision: 4, goal: "In hai mặt", criteria: ["Màu", "Khổ giấy"] });
  assert.equal(next.work.req_version, 3);
  assert.deepEqual(next.affected_criteria.map(x => [x.id, x.status, x.evidence]), [[a, "chua_kiem", null]]);
  assert.deepEqual(workGet(ctx, work_id).criteria.map(x => x.text), ["Màu", "Khổ giấy"]);
  assert.throws(() => workClose(ctx, { ...success, op_id: undefined, expected_revision: 5 }), { code: "INVALID" });
  assert.equal(workSearch(ctx, { query: "chu ky" }).items.length, 0);
});

test("cancelling an open work returns outstanding reminders and replay checks the note label", () => {
  const ctx = makeCtx();
  const work_id = workOpen(ctx, { ...basic, label: "cong_khai", criteria: ["Bản in"] }).work.id;
  const reminder = { text: "Xem lại bản in", remind_at: "2026-12-26T12:00" };
  const kept = noteCapture(ctx, { work_id, raw: "Nhắc kiểm tra", reminder });
  const cancelled = noteCapture(ctx, { work_id, raw: "Nhắc bổ sung", reminder });
  noteCapture(ctx, { raw: "Bỏ lời nhắc bổ sung", undo_note_id: cancelled.note.id });
  const input = { work_id, expected_revision: 1, outcome: "huy" as const, op_id: "cancel", summary: "Ngừng in" };
  const result = workClose(ctx, input);
  assert.equal(result.work.status, "huy");
  assert.deepEqual(result.open_reminders.map(r => r.id), [kept.reminder!.id]);
  assert.deepEqual(workClose(ctx, input), result);
  const restricted = as(ctx, { ...LOCAL, maxLabel: "cong_khai" });
  assert.deepEqual(workClose(restricted, input).open_reminders, []);
});

test("two connections race on the same revision and the loser sees the winning row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "w1-"));
  const path = join(dir, "work.sqlite");
  const ctx = makeCtx({ path });
  const work_id = workOpen(ctx, basic).work.id;
  const expected_revision = workGet(ctx, work_id).work.revision;
  const worker = new Worker(` 
    const { parentPort, workerData } = require("node:worker_threads");
    const { fileURLToPath } = require("node:url");
    const { makeCtx } = require(fileURLToPath(workerData.helpers));
    const { workGet, workUpdate } = require(fileURLToPath(workerData.work));
    const ctx = makeCtx({ path: workerData.path });
    const work_id = workerData.work_id;
    const expected_revision = workGet(ctx, work_id).work.revision;
    parentPort.once("message", () => {
      try { parentPort.postMessage(workUpdate(ctx, { work_id, expected_revision, title: "B" })); }
      catch (e) { parentPort.postMessage({ code: e.code, current: e.detail.current }); }
      finally { ctx.db.close(); }
    });
    parentPort.postMessage(expected_revision);
  `, { eval: true, workerData: { path, work_id, helpers: import.meta.resolve("./helpers.ts"), work: import.meta.resolve("../src/core/work.ts") } });
  try {
    assert.deepEqual(await once(worker, "message"), [expected_revision]);
    const other = once(worker, "message");
    worker.postMessage("go");
    let mine;
    try { mine = workUpdate(ctx, { work_id, expected_revision, title: "A" }); }
    catch (e) {
      assert.ok(e instanceof AioError);
      mine = { code: e.code, current: e.detail.current };
    }
    const results = [mine, (await other)[0]];
    const current = workGet(ctx, work_id).work;
    assert.equal(current.revision, 2);
    assert.equal(results.filter(r => r.work).length, 1);
    assert.deepEqual(results.find(r => r.code), { code: "STALE_REVISION", current });
  } finally {
    await worker.terminate();
    ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("partial evidence, stale steps, goal change, closure and replay retain the history", t => {
  const ctx = makeCtx();
  t.after(() => ctx.db.close());
  const work_id = workOpen(ctx, { ...basic, next_step: "Chờ bản thử", criteria: ["A", "B", "C", "D", "E"] }).work.id;
  const results = workGet(ctx, work_id).criteria.map(c => ({ criterion_id: c.id, status: "dat" as const, evidence: "Đã thử " + c.text }));
  const update = { work_id, op_id: "partial", expected_revision: 1, results: results.slice(0, 4),
    status: "dang_cho" as const, waiting_for: "Duyệt", review_at: "2026-12-25", checkpoint: { body: "Đã thử bốn mục" } };
  const saved = workUpdate(ctx, update);
  assert.match(saved.reminder!, /Chờ bản thử/);
  assert.deepEqual(workUpdate(ctx, update), saved);
  assert.deepEqual(workGet(ctx, work_id).criteria.map(c => c.status), ["dat", "dat", "dat", "dat", "chua_kiem"]);
  const close = { work_id, expected_revision: 2, outcome: "xong" as const, summary: "Đã thử đủ" };
  assert.throws(() => workClose(ctx, close), bad);
  for (const results of [[update.results[0]!, update.results[0]!], [{ ...update.results[0]!, criterion_id: "khac" }]]) {
    assert.throws(() => workUpdate(ctx, { work_id, expected_revision: 2, results }), { code: "INVALID" });
    assert.throws(() => workClose(ctx, { ...close, results }), { code: "INVALID" });
  }
  const changed = workUpdate(ctx, { work_id, expected_revision: 2, status: "mo", goal: "In hai mặt" });
  assert.equal(changed.work.waiting_for, null);
  assert.ok(workGet(ctx, work_id).criteria.every(c => !c.evidence && c.status === "chua_kiem"));
  const detail = () => JSON.parse(String(ctx.db.prepare("SELECT detail FROM event WHERE object_id=? ORDER BY id DESC LIMIT 1").get(work_id)!.detail));
  assert.equal(detail().before.criteria[3].evidence, "Đã thử D");
  assert.equal(detail().before.goal, basic.goal);
  assert.equal(detail().before.waiting_for, "Duyệt");
  const done = { ...close, expected_revision: 3, op_id: "done", results };
  const closed = workClose(ctx, done);
  assert.equal(closed.work.next_step, null);
  assert.equal(detail().before.next_step, "Chờ bản thử");
  const reopened = workUpdate(ctx, { work_id, expected_revision: 4, status: "mo", checkpoint: { body: "Rà lại" } });
  assert.equal(reopened.work.next_step, null);
  assert.deepEqual(workClose(ctx, done), closed);
  assert.deepEqual(workUpdate(ctx, update), saved);
  assert.equal(workGet(ctx, work_id).work.revision, 5);
  assert.equal(ctx.db.prepare("SELECT count(*) n FROM checkpoint WHERE work_id=?").get(work_id)?.n, 3);
});
