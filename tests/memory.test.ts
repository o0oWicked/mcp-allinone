import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server/tools.ts";
import { contextGet } from "../src/core/context.ts";
import { sha256 } from "../src/core/db.ts";
import { projectSave } from "../src/core/project.ts";
import { memoryRecord, memorySearch } from "../src/core/memory.ts";
import { recordPrompt, verifyQuote } from "../src/core/prompts.ts";
import { DAY, iso } from "../src/core/time.ts";
import { workDecide, workOpen } from "../src/core/work.ts";
import { as, LOCAL, makeCtx, PHONE, T0 } from "./helpers.ts";

const basic = { title: "Bản thảo", goal: "Gửi bản cuối" };
const dir = mkdtempSync(join(tmpdir(), "aio-memory-"));
after(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, "a.txt"), "căn cứ");
const workspaces = [{ name: "w", path: dir, label: "noi_bo" as const, rights: ["doc" as const] }];
const source = { kind: "file", ref: "w:a.txt", hash: sha256(Buffer.from("căn cứ")) };

test("only exact words, within this session and work or unbound, until expiry", () => {
  const ctx = makeCtx();
  const text = "Giữ  nguyên\n  bản đầu";
  const quote = "Giữ nguyên bản đầu";
  const { id } = recordPrompt(ctx, { session_id: "s1", text, cwd: "test" });
  const work_id = workOpen(ctx, basic).work.id;
  const check = (quote: string) => verifyQuote(ctx, { quote, work_id });
  assert.equal(check(quote).prompt_id, id);
  assert.equal(check(quote).full_text, text);
  for (const q of ["bản đầu", "giữ nguyên bản đầu", "Giu nguyen ban dau", "Giữ bản đầu"]) assert.equal(check(q).ok, false);
  assert.equal(verifyQuote(as(ctx, PHONE), { quote, work_id }).ok, false);
  assert.equal(verifyQuote(as(ctx, { ...LOCAL, sessionId: "s2" }), { quote, work_id }).ok, false);
  const bound = "Chuyển sang bản mới";
  recordPrompt(ctx, { session_id: "s1", text: bound });
  assert.equal(check(bound).ok, true);
  const other = workOpen(ctx, basic).work.id;
  assert.equal(verifyQuote(ctx, { quote: bound, work_id: other }).ok, false);
  assert.equal(verifyQuote(ctx, { quote, work_id: other }).ok, true);
  ctx.clock.t += 14 * DAY;
  assert.equal(check(quote).ok, false);
  recordPrompt(ctx, { session_id: "s1", text: "token=private123, mật khẩu: tamthoi" });
  const rows = ctx.db.prepare("SELECT text,expires_at FROM prompt_log").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.expires_at, iso(T0 + 28 * DAY));
  assert.doesNotMatch(String(rows[0]?.text), /private123|tamthoi/);
  assert.doesNotMatch(JSON.stringify(ctx.db.prepare("SELECT detail FROM event").all()), /token|private123|bản đầu/);
});

test("a quote cannot discard a negation or condition on either side", () => {
  const ctx = makeCtx();
  const work_id = workOpen(ctx, basic).work.id;
  const quote = "xóa toàn bộ";
  for (const text of ["tôi không đồng ý xóa toàn bộ", "ĐỪNG xóa toàn bộ", "chưa nên xóa toàn bộ", "khoan xóa toàn bộ",
    "xóa toàn bộ nếu có bản sao", "xóa toàn bộ trừ khi cần giữ", "giữ chứ sao lại xóa toàn bộ"]) {
    recordPrompt(ctx, { session_id: "s1", text });
    const proof = verifyQuote(ctx, { quote, work_id });
    assert.equal(proof.ok, false);
    assert.equal(proof.full_text, text);
    assert.match(proof.why, /phủ định.*điều kiện.*cả câu/);
    assert.equal(verifyQuote(ctx, { quote: text, work_id }).ok, true);
  }
  const decision = workDecide(ctx, { work_id, quote, body: "Xóa hết" });
  assert.equal(decision.decision.said_by, "ai");
  assert.equal(decision.verified, false);
  assert.match(decision.note, /cả câu/);
  for (const text of ["Tuyệt đối tránh xóa toàn bộ", "Do NOT xóa toàn bộ", "Mình xóa toàn bộ được chưa ạ?", "Có nên xóa toàn bộ?", "xóa toàn bộ hay giữ lại"]) {
    recordPrompt(ctx, { session_id: "s1", text });
    assert.equal(verifyQuote(ctx, { quote, work_id }).ok, false, text);
  }
  recordPrompt(ctx, { session_id: "s1", text: "Xem rồi. Đồng ý xóa toàn bộ bản nháp cũ nhé. Cảm ơn" });
  recordPrompt(ctx, { session_id: "s1", text: "token=abc123xyz" });
  assert.equal(verifyQuote(ctx, { quote: "[đã che]", work_id }).ok, false);
  const kept = workDecide(ctx, { work_id, quote, body: "Xóa hết" });
  assert.equal(kept.verified, true);
  assert.equal(kept.decision.quote, "Đồng ý xóa toàn bộ bản nháp cũ nhé.");
  assert.throws(() => recordPrompt(as(ctx, { ...LOCAL, name: "codex-cli" }), { session_id: "s1", text: "chen vào" }), { code: "FORBIDDEN" });
});

test("work decisions cannot forge attribution, cross works or partially replace protected decisions", () => {
  const ctx = makeCtx();
  const work_id = workOpen(ctx, basic).work.id;
  const quote = "Chọn bản màu xanh";
  recordPrompt(ctx, { session_id: "s1", text: quote });
  const first = workDecide(ctx, { work_id, quote, body: "Màu xanh" });
  assert.equal(first.verified, true);
  assert.equal(first.decision.said_by, "anh");
  assert.equal(first.decision.status, "hieu_luc");
  assert.equal(first.decision.scope_work, work_id);
  const forged = { work_id, body: "Cỡ giấy A4", said_by: "anh", scope_project: "other", source };
  const ai = workDecide(ctx, forged);
  assert.equal(ai.decision.said_by, "ai");
  assert.equal(ai.decision.scope_project, null);
  assert.equal(ai.decision.status, "hieu_luc");
  assert.match(ai.note, /Chưa xác nhận là lời anh/);
  const replaces = [ai.decision.id, first.decision.id];
  const conflict = workDecide(ctx, { work_id, body: "A5 màu đỏ", replaces }).decision;
  assert.equal(conflict.status, "xung_dot");
  const deps = ctx.db.prepare("SELECT kind,target_memory FROM memory_dep WHERE memory_id=?");
  assert.deepEqual(deps.all(conflict.id).map(d => [d.kind, d.target_memory]), replaces.map(id => ["xung_dot", id]));
  assert.equal(memorySearch(ctx, {}).items.filter(m => m.status === "hieu_luc").length, 2);
  const limited = memorySearch(ctx, { limit: 2 });
  assert.equal(limited.omitted_count, 1);
  assert.match(limited.omitted_reason.join(" "), /1 xung đột/);
  const payload = { work_id, body: "Đổi cả hai", quote: "Đổi sang A5 màu đỏ", replaces, op_id: "decide" };
  recordPrompt(ctx, { session_id: "s1", text: payload.quote });
  assert.throws(() => workDecide(ctx, { ...payload, replaces: [...replaces, "missing"] }), { code: "NOT_FOUND" });
  assert.equal(memorySearch(ctx, {}).items.length, 3);
  const changed = workDecide(ctx, payload);
  assert.deepEqual(workDecide(ctx, payload), changed);
  assert.deepEqual(deps.all(changed.decision.id).map(d => d.kind), ["thay_cho", "thay_cho", "thay_cho"]);
  assert.deepEqual(memorySearch(ctx, {}).items.map(m => m.status), ["hieu_luc"], "the user's words close the whole conflict");
  const inactive = memorySearch(ctx, { include_inactive: true }).items.filter(m => m.status === "bi_thay");
  assert.deepEqual(inactive.map(m => m.revision), [2, 2, 2]);
  const other = workOpen(ctx, basic).work.id;
  assert.throws(() => workDecide(ctx, { work_id: other, body: "Sai việc", replaces: [changed.decision.id] }), { code: "INVALID" });
  assert.doesNotMatch(JSON.stringify(ctx.db.prepare("SELECT * FROM event").all()), /A5|màu xanh|giấy/);
});

test("scope, provenance, source dependencies, candidates and search order", () => {
  const ctx = makeCtx({ workspaces });
  const scope_work = workOpen(ctx, basic).work.id;
  const forged = { kind: "su_that" as const, body: "Chưa biết", said_by: "anh", status: "hieu_luc" };
  const unconfirmed = memoryRecord(ctx, forged);
  assert.equal(unconfirmed.memory.said_by, "ai");
  assert.equal(unconfirmed.memory.status, "ung_vien");
  assert.match(unconfirmed.note, /cá nhân/);
  for (const op_id of ["one", "two", "three"]) {
    const input = { kind: "su_that" as const, body: "Đơn hàng", source, scope_work, op_id };
    const result = memoryRecord(ctx, input);
    assert.deepEqual(memoryRecord(ctx, input), result);
    assert.equal(result.memory.said_by, "nguon");
    assert.equal(result.memory.status, "hieu_luc");
    assert.ok(result.note.includes(scope_work));
    assert.equal(ctx.db.prepare("SELECT kind FROM memory_dep WHERE memory_id=?").get(result.memory.id)?.kind, "dua_vao");
  }
  const found = memorySearch(ctx, { query: "don hang", work_id: scope_work });
  assert.equal(found.items.length, 3);
  assert.equal(found.items[2]?.source_state, "tệp nguồn còn nguyên");
  for (const bad of [{ ...source, kind: "url" }, { ...source, hash: " " }, { kind: "doc", ref: "a" },
    { ...source, hash: "abc" }, { ...source, ref: "w:khac.txt" }, { ...source, kind: "commit" }, { ...source, kind: "doc" }]) {
    assert.equal(memoryRecord(ctx, { ...forged, source: bad }).memory.status, "ung_vien");
  }
  for (const kind of ["so_thich", "quyet_dinh"] as const) {
    const input = { kind, body: "Dùng nền trắng", source };
    assert.equal(memoryRecord(ctx, input).memory.status, "ung_vien");
    assert.equal(memoryRecord(ctx, { ...input, scope_pack: "code" }).memory.status, "ung_vien");
    assert.equal(memoryRecord(ctx, { ...input, scope_work }).memory.status, "hieu_luc");
    recordPrompt(ctx, { session_id: "s1", text: input.body });
    const personal = memoryRecord(ctx, { ...input, quote: input.body });
    assert.equal(personal.memory.said_by, "anh");
    assert.equal(personal.memory.status, "hieu_luc");
  }
  const items = memorySearch(ctx, {}).items;
  assert.equal(items[0]?.status, "hieu_luc");
  assert.equal(items.at(-1)?.status, "ung_vien");
  assert.equal(memorySearch(ctx, { kind: "so_thich", pack: "code" }).items.length, 1);
});

test("memory replacement preserves human statements and ignores stale or unproven proposals", () => {
  const ctx = makeCtx({ workspaces });
  const quote = "Bản chính dùng tiếng Việt";
  recordPrompt(ctx, { session_id: "s1", text: quote });
  const input = { kind: "su_that" as const, body: "Bản chính" };
  const original = memoryRecord(ctx, { ...input, quote }).memory;
  const replaces = [original.id];
  const candidate = memoryRecord(ctx, { ...input, body: "Tiếng Anh", source, replaces }).memory;
  assert.equal(candidate.status, "xung_dot");
  assert.equal(ctx.db.prepare("SELECT kind FROM memory_dep WHERE target_memory=?").get(original.id)?.kind, "xung_dot");
  assert.equal(memorySearch(ctx, {}).items[0]?.id, original.id);
  const nextQuote = "Bản chính dùng tiếng Anh";
  recordPrompt(ctx, { session_id: "s1", text: nextQuote });
  const next = memoryRecord(ctx, { ...input, quote: nextQuote, body: "Tiếng Anh", replaces }).memory;
  assert.equal(next.status, "hieu_luc");
  assert.throws(() => memoryRecord(ctx, { ...input, quote, replaces }), { code: "BAD_TRANSITION" });
  const machine = memoryRecord(ctx, { ...input, source }).memory;
  assert.equal(memoryRecord(ctx, { ...input, replaces: [machine.id] }).memory.status, "ung_vien");
  assert.ok(memorySearch(ctx, {}).items.some(m => m.id === machine.id && m.status === "hieu_luc"));
  assert.equal(memoryRecord(ctx, { ...input, source, replaces: [machine.id] }).memory.status, "hieu_luc");
  assert.ok(!memorySearch(ctx, {}).items.some(m => m.id === machine.id));
});

test("only the user's own words settle a conflict", () => {
  const ctx = makeCtx();
  const { work } = workOpen(ctx, { title: "Mẫu báo giá", goal: "Chốt mẫu" });
  recordPrompt(ctx, { session_id: "s1", text: "Dùng mẫu báo giá số một" });
  const a = workDecide(ctx, { work_id: work.id, body: "Mẫu một", quote: "Dùng mẫu báo giá số một" }).decision;
  const b = workDecide(ctx, { work_id: work.id, body: "Mẫu hai", replaces: [a.id] }).decision;
  assert.equal(b.status, "xung_dot");
  assert.throws(() => workDecide(ctx, { work_id: work.id, body: "Mẫu ba", replaces: [b.id] }), { code: "BAD_TRANSITION" });
  recordPrompt(ctx, { session_id: "s1", text: "Chốt lại dùng mẫu số hai" });
  workDecide(ctx, { work_id: work.id, body: "Mẫu hai", quote: "Chốt lại dùng mẫu số hai", replaces: [a.id, b.id] });
  assert.deepEqual(memorySearch(ctx, { work_id: work.id }).items.map(m => [m.body, m.said_by, m.status]), [["Mẫu hai", "anh", "hieu_luc"]]);
});

test("at 60 days only unconfirmed candidates leave the default view, without deletes", () => {
  const ctx = makeCtx();
  const work_id = workOpen(ctx, basic).work.id;
  const body = "Giữ bản thử";
  memoryRecord(ctx, { kind: "bai_hoc", scope_work: work_id, body });
  const quote = "Chọn bản A.";
  recordPrompt(ctx, { session_id: "s1", text: quote });
  const original = workDecide(ctx, { work_id, body: "Bản A", quote }).decision;
  workDecide(ctx, { work_id, body: "Bản B", replaces: [original.id] });
  ctx.clock.t += 60 * DAY - 1;
  assert.equal(memorySearch(ctx, {}).items.length, 3);
  ctx.clock.t++;
  assert.deepEqual(memorySearch(ctx, {}).items.map(m => m.status), ["hieu_luc", "xung_dot"]);
  assert.equal(memorySearch(ctx, { include_inactive: true }).items.length, 3);
  assert.doesNotMatch(contextGet(ctx, { work_id }).text, /Giữ bản thử/);
  assert.match(contextGet(ctx, { work_id, include_inactive: true }).text, /Giữ bản thử/);
  ctx.clock.t += 365 * DAY;
  assert.match(contextGet(ctx, { work_id }).text.split("\n")[2]!, /Xung đột.*Bản B.*Bản A/);
});

test("based_on validates all ids before writing, inherits labels and does not leak across transactions", () => {
  const ctx = makeCtx();
  const phone = as(ctx, PHONE);
  const work_id = workOpen(ctx, basic).work.id;
  const project_id = projectSave(ctx, { name: "Dự án" }).project.id;
  const input = { kind: "su_that" as const, body: "Phụ thuộc" };
  const a = memoryRecord(ctx, { ...input, scope_project: project_id }).memory;
  const b = memoryRecord(ctx, { ...input, label: "khach_hang", body: "Dữ liệu riêng" }).memory;
  for (const [id, code] of [[b.id, "FORBIDDEN"], ["missing", "NOT_FOUND"]] as const) {
    const req = { work_id, body: "Đổi", based_on: [a.id, id] };
    assert.throws(() => workDecide(phone, req), { code, message: /^(?!.*Dữ liệu riêng)/ });
    assert.throws(() => memoryRecord(phone, { ...input, based_on: req.based_on }), { code });
    assert.equal(phone.basedOn, undefined);
  }
  assert.equal(memorySearch(ctx, {}).items.length, 2);
  const req = { work_id, body: "Đổi", based_on: [b.id, b.id], op_id: "go" };
  const decision = workDecide(ctx, req);
  assert.deepEqual(workDecide(ctx, req), decision);
  assert.equal(decision.decision.label, "khach_hang");
  assert.equal(ctx.basedOn, undefined);
  const derived = memoryRecord(phone, { ...input, based_on: [a.id, a.id], op_id: "replay" });
  assert.equal(derived.memory.label, "noi_bo");
  assert.equal(ctx.db.prepare("SELECT count(*) n FROM memory_dep WHERE kind='dua_vao'").get()?.n, 2);
  const indirect = { work_id, body: "Theo bài học", based_on: [derived.memory.id], op_id: "replay-work" };
  workDecide(phone, indirect);
  projectSave(ctx, { project_id, expected_revision: 1, label: "khach_hang" });
  assert.throws(() => workDecide(phone, indirect), { code: "FORBIDDEN" });
  assert.equal(memorySearch(phone, {}).items.length, 0);
  assert.throws(() => memoryRecord(phone, { ...input, based_on: [a.id, a.id], op_id: "replay" }), { code: "FORBIDDEN" });
});

test("MCP accepts based_on on both tools, ignores handshake name and offers no review operation", async t => {
  const ctx = makeCtx();
  const work_id = workOpen(ctx, basic).work.id;
  const base = memoryRecord(ctx, { kind: "su_that", body: "Căn cứ" }).memory;
  const server = createServer(ctx);
  const client = new Client({ name: "console", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); ctx.db.close(); });
  await server.connect(b);
  await client.connect(a);
  assert.ok(!(await client.listTools()).tools.some(tool => /review|xac_nhan/.test(tool.name)));
  for (const [name, args] of [["work_decide", { work_id }], ["memory_record", { kind: "bai_hoc" }]] as const) {
    const result = await client.callTool({ name, arguments: { ...args, body: "Kết luận", based_on: [base.id] } });
    assert.ok(!result.isError, JSON.stringify(result.content));
  }
  assert.equal(ctx.db.prepare("SELECT count(*) n FROM memory_dep WHERE kind='dua_vao' AND target_memory=?").get(base.id)?.n, 2);
  assert.equal(ctx.db.prepare("SELECT count(*) n FROM event WHERE client='console'").get()?.n, 0);
});
