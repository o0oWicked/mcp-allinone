import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sha256 } from "../src/core/db.ts";
import { recordPrompt } from "../src/core/prompts.ts";
import { memoryRecord, memorySearch } from "../src/core/memory.ts";
import { reviewDecide, reviewList } from "../src/core/review.ts";
import { sourceStates } from "../src/core/sources.ts";
import { workDecide, workOpen } from "../src/core/work.ts";
import { as, LOCAL, makeCtx, PHONE } from "./helpers.ts";

const consoleClient = { ...LOCAL, name: "console", sessionId: null };
const input = { kind: "bai_hoc" as const, body: "Dòng cũ" };
test("only the console can review, reword, confirm and withdraw with revision checks", () => {
  const ctx = makeCtx();
  const admin = as(ctx, consoleClient);
  const { id } = memoryRecord(ctx, input).memory;
  const req = { id, expected_revision: 1, action: "xac_nhan" as const, body: "Bản mới" };
  for (const c of [LOCAL, PHONE, { ...LOCAL, name: "codex-cli" }]) {
    assert.throws(() => reviewDecide(as(ctx, c), req), { code: "FORBIDDEN" });
    assert.throws(() => reviewList(as(ctx, c)), { code: "FORBIDDEN" });
  }
  const saved = reviewDecide(admin, req);
  assert.deepEqual(saved.changed, [id]);
  assert.equal(saved.memory.revision, 2);
  assert.equal(saved.memory.said_by, "anh");
  assert.equal(memorySearch(ctx, { query: "cu" }).items.length, 0);
  assert.equal(memorySearch(ctx, { query: "moi" }).items[0]?.body, req.body);
  assert.throws(() => reviewDecide(admin, req), { code: "STALE_REVISION", detail: { current: saved.memory } });
  assert.throws(() => reviewDecide(admin, { ...req, expected_revision: 2 }), { code: "BAD_TRANSITION" });
  const dep = memoryRecord(ctx, { ...input, based_on: [id] }).memory;
  const removed = reviewDecide(admin, { id, expected_revision: 2, action: "thu_hoi" });
  assert.equal(removed.memory.status, "thu_hoi");
  assert.equal(sourceStates(ctx, [dep]).get(dep.id)?.state, "da_doi");
  assert.doesNotMatch(JSON.stringify(ctx.db.prepare("SELECT * FROM event").all()), /Dòng cũ|Bản mới/);
});

test("merge identical suggestions only for display, preserve scopes and limit suggestions", () => {
  const ctx = makeCtx({ client: consoleClient });
  memoryRecord(ctx, input);
  memoryRecord(ctx, input);
  memoryRecord(ctx, { ...input, scope_pack: "code" });
  assert.equal(reviewList(ctx).candidates.length, 2);
  assert.equal(memorySearch(ctx, {}).items.length, 3);
  for (let i = 0; i < 10; i++) memoryRecord(ctx, { ...input, body: String(i) });
  assert.equal(reviewList(ctx).candidates.length, 10);
  assert.equal(reviewList(ctx).omitted_count, 2);
});

test("keeping either side resolves all competing sides in one transaction", () => {
  for (const keepOriginal of [true, false]) {
    const ctx = makeCtx({ client: consoleClient });
    const work_id = workOpen(ctx, { title: "Chốt", goal: "Màu" }).work.id;
    const a = memoryRecord(ctx, { kind: "quyet_dinh", scope_work: work_id, body: "Đỏ" }).memory;
    reviewDecide(ctx, { id: a.id, expected_revision: 1, action: "xac_nhan" });
    const b = workDecide(ctx, { work_id, body: "Xanh" }).decision;
    const c = workDecide(ctx, { work_id, body: "Tím", replaces: [a.id, b.id] }).decision;
    const conflict = reviewList(ctx, { limit: 0 }).conflicts[0]!;
    assert.equal(conflict.id, c.id);
    assert.deepEqual(conflict.against.map(m => m.body), ["Đỏ", "Xanh"]);
    assert.throws(() => reviewDecide(ctx, { id: c.id, expected_revision: 1, action: "xac_nhan" }), { code: "BAD_TRANSITION" });
    const winner = keepOriginal ? a : c;
    const req = { id: winner.id, expected_revision: keepOriginal ? 2 : 1, action: "giu_cai_nay" as const };
    ctx.db.exec("CREATE TRIGGER fail BEFORE UPDATE ON memory WHEN NEW.said_by='anh' AND NEW.status='hieu_luc' BEGIN SELECT RAISE(ABORT,'stop'); END");
    assert.throws(() => reviewDecide(ctx, req), /stop/);
    assert.equal(memorySearch(ctx, {}).items.length, 3);
    ctx.db.exec("DROP TRIGGER fail");
    const result = reviewDecide(ctx, req);
    assert.equal(result.memory.said_by, "anh");
    assert.equal(result.memory.status, "hieu_luc");
    // Rejecting the proposal must not also cost the user the other version it wanted to replace.
    const left = keepOriginal ? [a.id, b.id] : [c.id];
    assert.equal(result.changed.length, keepOriginal ? 2 : 3);
    assert.deepEqual(memorySearch(ctx, {}).items.map(m => m.id).sort(), left.sort());
    assert.equal(reviewList(ctx).conflicts.length, 0);
    assert.equal(memorySearch(ctx, { include_inactive: true }).items.filter(m => m.status === "bi_thay").length, 3 - left.length);
  }
});

test("rival proposals: both warn on the version in use, and settling either way leaves one", () => {
  for (const settle of ["console", "quote", "quote-on-proposal"]) {
    const ctx = makeCtx();
    const admin = as(ctx, consoleClient);
    const work_id = workOpen(ctx, { title: "Chốt", goal: "Màu" }).work.id;
    recordPrompt(ctx, { session_id: "s1", text: "Chọn màu đỏ nhé em" });
    const o = workDecide(ctx, { work_id, body: "Đỏ", quote: "Chọn màu đỏ nhé em" }).decision;
    const p1 = workDecide(ctx, { work_id, body: "Xanh", replaces: [o.id] }).decision;
    const p2 = workDecide(ctx, { work_id, body: "Tím", replaces: [o.id] }).decision;
    assert.deepEqual(memorySearch(ctx, { query: "Đỏ" }).items[0]!.disputed_by.sort(), [p1.id, p2.id].sort());
    let winner = p1.id;
    if (settle === "console") reviewDecide(admin, { id: p1.id, expected_revision: 1, action: "giu_cai_nay" });
    else {
      recordPrompt(ctx, { session_id: "s1", text: "Thôi chuyển sang vàng" });
      recordPrompt(ctx, { session_id: "s1", text: "Chuyển hẳn sang màu vàng" });
      winner = workDecide(ctx, { work_id, body: "Vàng", quote: "Chuyển hẳn sang màu vàng",
        replaces: [settle === "quote" ? o.id : p1.id] }).decision.id;
    }
    assert.deepEqual(memorySearch(ctx, {}).items.map(m => m.id), [winner], settle);
  }
});

test("confirming a changed file rehashes only that memory", t => {
  const dir = mkdtempSync(join(tmpdir(), "aio-rehash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = makeCtx({ client: consoleClient, workspaces: [{ name: "w", path: dir, label: "noi_bo", rights: ["doc"] }] });
  writeFileSync(join(dir, "a.txt"), "cũ");
  const source = { kind: "file", ref: "w:a.txt", hash: sha256(Buffer.from("cũ")) };
  const a = memoryRecord(ctx, { ...input, source }).memory;
  const b = memoryRecord(ctx, { ...input, source }).memory;
  writeFileSync(join(dir, "a.txt"), "mới");
  assert.equal(reviewList(ctx).stale.length, 2);
  reviewDecide(ctx, { id: a.id, expected_revision: 1, action: "xac_nhan" });
  assert.equal(sourceStates(ctx, [a]).get(a.id)?.state, "con_nguyen");
  assert.deepEqual(reviewList(ctx).stale.map(m => m.id), [b.id]);
});
