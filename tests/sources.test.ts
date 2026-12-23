import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileRead } from "../src/adapters/files.ts";
import { contextGet } from "../src/core/context.ts";
import { memoryRecord, memorySearch } from "../src/core/memory.ts";
import { recordPrompt } from "../src/core/prompts.ts";
import { sourceStates } from "../src/core/sources.ts";
import { workOpen } from "../src/core/work.ts";
import { as, makeCtx, PHONE } from "./helpers.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "aio-source-"));
  const ctx = makeCtx({ workspaces: [{ name: "ws", path: dir, label: "noi_bo", rights: ["doc"] }] });
  t.after(() => { ctx.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "a.md");
  writeFileSync(path, "gốc\ndòng hai");
  const hash = fileRead(ctx, { files: [{ workspace: "ws", path: "a.md" }] }).files[0]!.hash;
  const source = { kind: "file", ref: "ws:a.md", hash };
  return { ctx, source, path };
}

test("live hash, missing file and user intent, without ledger writes or stale items winning a limit", t => {
  const { ctx, source, path } = fixture(t);
  const work_id = workOpen(ctx, { title: "Giao", goal: "Đọc" }).work.id;
  const input = { kind: "su_that" as const, scope_work: work_id };
  const good = memoryRecord(ctx, { ...input, body: "Còn tốt", source: { ...source, kind: "doc" } }).memory;
  const file = memoryRecord(ctx, { ...input, body: "Mẩu cũ", source }).memory;
  const quote = "Chốt dùng bản đỏ.";
  recordPrompt(ctx, { session_id: "s1", text: quote });
  const user = memoryRecord(ctx, { ...input, body: "Bản đỏ", kind: "quyet_dinh", quote, source }).memory;
  ctx.db.exec("PRAGMA query_only=ON");
  assert.equal(sourceStates(ctx, [file]).get(file.id)?.state, "con_nguyen");
  writeFileSync(path, "gốc\nđổi dòng hai");
  const states = sourceStates(ctx, [user, file]);
  assert.equal(states.get(file.id)?.state, "da_doi");
  assert.equal(states.get(user.id)?.state, "da_doi");
  const result = memorySearch(ctx, { work_id });
  assert.deepEqual(result.items.map(m => m.id), [user.id, good.id, file.id]);
  assert.match(result.items.at(-1)!.source_state, /nguồn đã đổi, kiểm lại trước khi dùng/);
  assert.equal(memorySearch(ctx, { limit: 1, kind: "su_that" }).items[0]!.id, good.id);
  const { text } = contextGet(ctx, { work_id });
  assert.match(text, /Quyết định có hiệu lực.*Bản đỏ.*tệp nguồn đã đổi.*lời anh vẫn có hiệu lực/);
  assert.match(text, /Mẩu cũ.*nguồn đã đổi, kiểm lại trước khi dùng/);
  assert.doesNotMatch(text, /có hiệu lực.*Mẩu cũ/);
  assert.ok(text.indexOf("Còn tốt") < text.indexOf("Mẩu cũ"));
  unlinkSync(path);
  assert.equal(sourceStates(ctx, [file]).get(file.id)?.state, "khong_con");
  assert.match(contextGet(ctx, { work_id }).text, /Mẩu cũ.*nguồn không còn, kiểm lại trước khi dùng/);
});

test("unknown sources, denied clients and expired time are explicit", t => {
  const { ctx, source } = fixture(t);
  const m = memoryRecord(ctx, { kind: "su_that", body: "Một", source }).memory;
  const unknown = memoryRecord(ctx, { kind: "su_that", body: "Hai", source: { ...source, kind: "doc" } }).memory;
  const noAccess = { ...ctx, workspaces: [{ ...ctx.workspaces[0]!, rights: [] }] };
  for (const state of [sourceStates(ctx, [m], 0).get(m.id), sourceStates(ctx, [unknown]).get(unknown.id),
    sourceStates(as(ctx, { ...PHONE, maxLabel: "ca_nhan" }), [m]).get(m.id), sourceStates(noAccess, [m]).get(m.id),
    sourceStates({ ...ctx, workspaces: [] }, [m]).get(m.id)]) {
    assert.equal(state?.state, "chua_kiem");
    assert.ok(state?.why);
  }
});

test("dependent memory sees replacement even without a file of its own", t => {
  const { ctx, source } = fixture(t);
  const input = { kind: "su_that" as const, body: "Căn cứ", source };
  const base = memoryRecord(ctx, input).memory;
  const m = memoryRecord(ctx, { kind: "bai_hoc", body: "Bài học", based_on: [base.id] }).memory;
  memoryRecord(ctx, { ...input, body: "Căn cứ khác", replaces: [base.id] });
  assert.equal(sourceStates(ctx, [m]).get(m.id)?.state, "da_doi");
  assert.match(memorySearch(ctx, { kind: "bai_hoc" }).items[0]!.source_state, /đã đổi/);
});

test("a changed source reaches indirect dependents even when a search excludes the source itself", t => {
  const { ctx, source, path } = fixture(t);
  const base = memoryRecord(ctx, { kind: "su_that", body: "Tài liệu", source }).memory;
  const mid = memoryRecord(ctx, { kind: "bai_hoc", body: "Ghi chú", based_on: [base.id] }).memory;
  const end = memoryRecord(ctx, { kind: "cach_lam", body: "Kết luận", based_on: [mid.id] }).memory;
  writeFileSync(path, "Đã thay đổi");
  const states = sourceStates(ctx, [end]);
  assert.deepEqual([...states.keys()], [end.id]);
  assert.equal(states.get(end.id)?.state, "da_doi");
  assert.match(memorySearch(ctx, { query: "ket luan" }).items[0]!.source_state, /kiểm lại trước khi dùng/);
});
