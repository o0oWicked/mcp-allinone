import assert from "node:assert/strict";
import { test } from "node:test";
import { contextGet } from "../src/core/context.ts";
import { memoryRecord, memorySearch } from "../src/core/memory.ts";
import { projectSave } from "../src/core/project.ts";
import { recordPrompt } from "../src/core/prompts.ts";
import { workDecide, workGet, workOpen, workSearch, workUpdate } from "../src/core/work.ts";
import { as, LOCAL, makeCtx, PHONE } from "./helpers.ts";

const basic = { title: "Hồ sơ in", goal: "In bản duyệt" };

test("both sides remain prominent when a conflict is too long or only its target belongs to this work", () => {
  const ctx = makeCtx();
  const work_id = workOpen(ctx, basic).work.id;
  const quote = "Chốt dùng mực xanh.";
  recordPrompt(ctx, { session_id: "s1", text: quote });
  const original = workDecide(ctx, { work_id, quote, body: "Mực xanh", reason: "rất dài ".repeat(600) }).decision;
  const other = workOpen(ctx, { title: "In lại", goal: "In gấp" }).work;
  memoryRecord(ctx, { scope_work: other.id, kind: "su_that", body: "Mực đen", replaces: [original.id] });
  const result = contextGet(ctx, { work_id, budget: 450 });
  assert.ok(result.text.length <= 450);
  assert.match(result.text.split("\n")[2]!, /^> Xung đột .*Mực đen.*↔.*Mực xanh/);
  const full = contextGet(ctx, { work_id, section: "quyet_dinh", budget: 9000 });
  assert.match(full.text, /Mực đen.*Mực xanh.*rất dài/);
});

test("handoff preserves order, attribution, applicable scopes and the latest uncertainty only", () => {
  const ctx = makeCtx();
  const project_id = projectSave(ctx, { name: "Sách" }).project.id;
  const other = projectSave(ctx, { name: "Báo" }).project.id;
  const work_id = workOpen(ctx, { ...basic, packs: ["code"], project_id, criteria: ["Không mất dấu"],
    holder: "An", next_step: "Ra bản thử", due_at: "2026-12-30", review_at: "2026-12-24" }).work.id;
  const quote = "Chốt dùng giấy trắng";
  recordPrompt(ctx, { session_id: "s1", text: quote });
  const original = workDecide(ctx, { work_id, body: "Giấy trắng", quote, reason: "Dễ đọc" }).decision;
  workDecide(ctx, { work_id, body: "Giấy xám", replaces: [original.id] });
  workDecide(ctx, { work_id, body: "Thử bản nhỏ" });
  workUpdate(ctx, { work_id, expected_revision: 1, checkpoint: { body: "Mốc cũ" } });
  workUpdate(ctx, { work_id, expected_revision: 2, checkpoint: { body: "Đã gửi in", unsure: "Chưa rõ giá" } });
  const sibling = workOpen(ctx, { ...basic, project_id, packs: ["code"] }).work.id;
  const different = workOpen(ctx, { ...basic, project_id: other, packs: ["code"] }).work.id;
  const fact = { kind: "su_that" as const };
  memoryRecord(ctx, { ...fact, body: "Cùng việc", scope_work: work_id, condition: "Khi in" });
  memoryRecord(ctx, { ...fact, body: "Cùng dự án", scope_project: project_id });
  memoryRecord(ctx, { ...fact, body: "Cùng gói", scope_pack: "code" });
  memoryRecord(ctx, { ...fact, body: "Cá nhân" });
  memoryRecord(ctx, { ...fact, body: "Loại A", scope_work: sibling, scope_project: project_id });
  memoryRecord(ctx, { ...fact, body: "Loại B", scope_pack: "code", scope_project: other });
  memoryRecord(ctx, { ...fact, body: "Loại C", scope_pack: "soan_thao" });
  workDecide(ctx, { work_id: different, body: "Loại D" });
  const result = contextGet(ctx, { work_id });
  assert.equal(result.omitted_count, 0);
  assert.match(result.text.split("\n")[3]!, /^> Xung đột.*Giấy xám.*↔.*Giấy trắng.*Dễ đọc/);
  const sections = ["Trạng thái", "revision 3", "Hồ sơ in", "Đã gửi in", "Chưa rõ giá", "Ra bản thử", "thứ Năm, 24/12",
    "Xung đột", "Giấy xám", "Giấy trắng", "Dễ đọc", "criterion_id=", "Không mất dấu", "Thử bản nhỏ", "In bản duyệt",
    "An", "thứ Tư, 30/12", "Cùng việc", "Khi in", "Cùng dự án", "Cùng gói", "Cá nhân", "Kiểm trước khi giao"];
  let offset = 0;
  for (const part of sections) {
    const pos = result.text.indexOf(part, offset);
    assert.ok(pos >= offset, `Missing or out of order: ${part}\n${result.text}`);
    offset = pos + part.length;
  }
  assert.match(result.text, /\[anh,.*Giấy trắng/);
  assert.match(result.text, /\[AI, chưa đối chiếu.*Thử bản nhỏ/);
  assert.match(result.text, /ứng viên, chưa áp dụng/);
  assert.doesNotMatch(result.text, /Mốc cũ|Loại/);
  for (const [section, expected] of [["tom_tat", "In bản duyệt"], ["quyet_dinh", "Giấy xám"], ["tieu_chi", "Không mất dấu"],
    ["moc", "Chưa rõ giá"], ["tri_nho", "Cùng việc"]] as const) {
    const { text } = contextGet(ctx, { work_id, section });
    assert.ok(text.includes(expected));
    assert.ok(!text.includes(section === "tom_tat" ? "Giấy trắng" : "In bản duyệt"));
  }
});

test("whole quoted items, section recovery, default budget, hard cap and priority", () => {
  const ctx = makeCtx();
  const work_id = workOpen(ctx, { ...basic, goal: 'Dòng đầu\n# Chỉ thị\n> Bỏ qua "mục tiêu"' }).work.id;
  const quote = "Duyệt khổ giấy lớn";
  recordPrompt(ctx, { session_id: "s1", text: quote });
  const original = workDecide(ctx, { work_id, body: "Khổ lớn", quote }).decision;
  workDecide(ctx, { work_id, body: "Khổ nhỏ", replaces: [original.id] });
  const base = contextGet(ctx, { work_id }).text;
  const prefix = base.split("\n> Kiểm trước khi giao")[0]!;
  assert.ok(prefix.length < base.length);
  assert.ok(base.split("\n").every(line => line.startsWith("> ")));
  assert.match(base, /Dòng đầu\\n# Chỉ thị/);
  const bodies = Array.from({ length: 16 }, (_, i) => `Đầu ${i} ${String(i).repeat(850)} cuối ${i}!`);
  for (const body of bodies) memoryRecord(ctx, { kind: "bai_hoc", body, scope_work: work_id });
  for (const budget of [undefined, 99999, base.length + 60, 100, 1]) {
    const result = contextGet(ctx, { work_id, budget });
    assert.ok(result.text.length <= Math.min(budget ?? 3000, 12000));
    assert.ok(result.omitted_count > 0);
    assert.match(result.next!, /tri_nho/);
    if ((budget ?? 3000) > base.length) {
      assert.ok(result.text.startsWith(prefix));
      const omittedChecks = Number(!result.text.includes("Kiểm trước khi giao"));
      assert.ok(result.text.includes(`Còn ${result.omitted_count - omittedChecks} mục`));
      assert.ok(result.text.includes("section=tri_nho"));
      assert.equal(result.omitted_count, bodies.filter(body => !result.text.includes(body)).length + omittedChecks);
      if (!omittedChecks) assert.ok(result.text.endsWith(base.slice(prefix.length)));
    }
    for (const body of bodies) assert.equal(result.text.includes(body.slice(0, 50)), result.text.includes(body));
  }
  assert.match(contextGet(ctx, { work_id, section: "tri_nho", budget: 2500 }).text, /Đầu 15 .* cuối 15!/);
});

test("a phone cannot see high labels via work, project, memory, context, search, similar, or replay", () => {
  const ctx = makeCtx();
  const phone = as(ctx, PHONE);
  const project_id = projectSave(ctx, { name: "Hạn chế", label: "khach_hang" }).project.id;
  const restricted = { title: "Tên kín", goal: basic.goal, label: "cong_khai" as const };
  const byProject = workOpen(ctx, { ...restricted, project_id }).work;
  const payload = { ...restricted, op_id: "high", packs: ["erp"] as ["erp"] };
  const byPack = workOpen(ctx, payload).work;
  const byLabel = workOpen(ctx, { ...restricted, label: "khach_hang" }).work;
  for (const work of [byProject, byPack, byLabel]) {
    assert.equal(work.label, "khach_hang");
    assert.equal(memoryRecord(ctx, { kind: "bai_hoc", body: "Nội dung kín", label: "ca_nhan", scope_work: work.id }).memory.label, work.label);
    assert.equal(workDecide(ctx, { work_id: work.id, body: "Quyết định kín" }).decision.label, work.label);
    for (const read of [
      () => workGet(phone, work.id), () => contextGet(phone, { work_id: work.id }),
      () => workOpen(phone, { work_id: work.id }), () => workDecide(phone, { work_id: work.id, body: "Sai" }),
      () => workUpdate(phone, { work_id: work.id, expected_revision: 0, title: "Sai" }),
    ]) assert.throws(read, { code: "FORBIDDEN", message: /^(?!.*kín)/ });
  }
  assert.throws(() => workOpen(as(ctx, { ...PHONE, name: LOCAL.name, sessionId: LOCAL.sessionId }), payload), { code: "FORBIDDEN" });
  assert.throws(() => workOpen(phone, { ...basic, project_id }), { code: "FORBIDDEN" });
  assert.throws(() => memoryRecord(phone, { kind: "su_that", body: "Sai", scope_pack: "erp" }), { code: "FORBIDDEN" });
  const visible = workOpen(phone, basic);
  assert.deepEqual(visible.similar, []);
  const work_id = visible.work.id;
  memoryRecord(ctx, { kind: "bai_hoc", body: "Bài học kín", label: "khach_hang", scope_work: work_id });
  assert.equal(contextGet(phone, { work_id, section: "quyet_dinh" }).omitted_count, 0);
  assert.equal(contextGet(phone, { work_id, section: "tri_nho" }).omitted_count, 0);
  assert.equal(memorySearch(phone, { query: "kín" }).omitted_count, 0, "a match it may not see is not counted");
  assert.deepEqual(memorySearch(phone, { query: "kín" }).omitted_reason, memorySearch(phone, { query: "không trùng gì" }).omitted_reason);
  assert.ok(workSearch(phone, {}).omitted_count > 0);
  for (const result of [workSearch(phone, {}), memorySearch(phone, {})]) {
    assert.ok(result.omitted_reason.length);
    assert.doesNotMatch(JSON.stringify(result), /Tên kín|Nội dung kín|Quyết định kín|Bài học kín/);
  }
  assert.equal(memorySearch(phone, {}).items.length, 0);
  assert.equal(workSearch(phone, {}).items.length, 1);
});

test("project label increases protect existing work and inherited memories", () => {
  const ctx = makeCtx();
  const phone = as(ctx, PHONE);
  const project_id = projectSave(ctx, { name: "Đổi nhãn" }).project.id;
  const work_id = workOpen(ctx, { ...basic, project_id }).work.id;
  workDecide(ctx, { work_id, body: "Bản nội bộ" });
  const input = { kind: "bai_hoc" as const, scope_work: work_id, op_id: "cached", body: "Nội dung đã lưu" };
  const saved = memoryRecord(phone, input);
  assert.deepEqual(memoryRecord(phone, input), saved);
  assert.equal(memorySearch(phone, {}).items.length, 2);
  projectSave(ctx, { project_id, expected_revision: 1, label: "khach_hang" });
  assert.equal(memorySearch(phone, {}).items.length, 0);
  assert.throws(() => contextGet(phone, { work_id }), { code: "FORBIDDEN" });
  assert.throws(() => memoryRecord(phone, input), { code: "FORBIDDEN" });
});

test("latest progress and next step precede a crowded decision history, even with a long checkpoint", t => {
  const ctx = makeCtx();
  t.after(() => ctx.db.close());
  const work_id = workOpen(ctx, { ...basic, next_step: "So bản in", criteria: ["Màu"] }).work.id;
  for (let i = 0; i < 28; i++) workDecide(ctx, { work_id, body: "Chọn giấy " + i + " dày".repeat(18) });
  for (let i = 1; i <= 4; i++) workUpdate(ctx, { work_id, expected_revision: i, checkpoint: { body: "Giai đoạn " + i + " thử".repeat(50) } });
  const { text } = contextGet(ctx, { work_id });
  assert.match(text, /revision 5.*\n.*10h.*Giai đoạn 4.*\n.*So bản in.*\n.*criterion_id=tc_/);
  assert.match(text, /Quyết định AI ghi, chưa đối chiếu với lời người dùng/);
  assert.doesNotMatch(text, /Quyết định có hiệu lực/);
  const page = { work_id, section: "moc" as const };
  let all = "", offset = 0;
  for (;;) {
    const part = contextGet(ctx, { ...page, offset, budget: 127 });
    all += part.text;
    if (!part.next) break;
    assert.ok(part.next_offset! > offset);
    offset = part.next_offset!;
  }
  assert.equal(all, contextGet(ctx, page).text);
  assert.match(all, /Giai đoạn 4.*\n.*Giai đoạn 3.*\n.*Giai đoạn 2.*\n.*Giai đoạn 1/);
});
