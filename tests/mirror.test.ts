import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { memoryRecord } from "../src/core/memory.ts";
import { exportMarkdown } from "../src/core/mirror.ts";
import { recordPrompt } from "../src/core/prompts.ts";
import { projectSave } from "../src/core/project.ts";
import { workOpen } from "../src/core/work.ts";
import { as, makeCtx, PHONE } from "./helpers.ts";

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "aio-mirror-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("one-way pages keep Markdown, embedded YAML, quotes and unsafe titles literal", t => {
  const dir = folder(t);
  const ctx = makeCtx();
  const { project } = projectSave(ctx, { name: "Bản thảo" });
  const body = "---\nid: giả\n---\n# Đổi tiêu đề\n```\n<script>\r---\n![ảnh](url)";
  const { work } = workOpen(ctx, { title: "../lạ:*?", goal: body, project_id: project.id });
  const quote = "Dùng đúng mẫu này";
  recordPrompt(ctx, { session_id: "s1", text: quote });
  const source = { kind: "doc", ref: "abc\n---\nngay: sai\u2028---", hash: "v1" };
  const a = memoryRecord(ctx, { kind: "su_that", body: "Cũ", source, quote }).memory;
  const b = memoryRecord(ctx, { kind: "su_that", body, source, quote, replaces: [a.id] }).memory;
  assert.deepEqual(exportMarkdown(ctx, dir), { written: 4, removed: 0, dir });
  assert.ok(existsSync(join(dir, "du-an", project.id + ".md")));
  assert.ok(existsSync(join(dir, "viec", work.id + ".md")));
  const path = join(dir, "tri-nho", b.id + ".md");
  const text = readFileSync(path, "utf8");
  assert.equal(text.match(/^---$/gm)?.length, 2);
  assert.doesNotMatch(text, /^(# Đổi|```|<script>|!\[)/m);
  assert.match(text, /    # Đổi tiêu đề/);
  const meta = parse(text.split("\n---\n")[0]!);
  assert.deepEqual(meta, { id: b.id, trang_thai: b.status, nhan: b.label, ai_noi: b.said_by,
    nguon: [source.ref], thay_cho: [a.id], ngay: b.updated_at });
  writeFileSync(path, "Sửa bên ngoài");
  exportMarkdown(ctx, dir);
  assert.equal(readFileSync(path, "utf8"), text);
});

test("remove only previously exported pages, reject traversal and unowned collisions", t => {
  const dir = folder(t);
  const ctx = makeCtx();
  const m = memoryRecord(ctx, { kind: "su_that", body: "Ẩn", label: "khach_hang" }).memory;
  mkdirSync(join(dir, "tri-nho"));
  const path = join(dir, "tri-nho", m.id + ".md");
  writeFileSync(path, "của tôi");
  assert.throws(() => exportMarkdown(ctx, dir), { code: "INVALID" });
  assert.equal(readFileSync(path, "utf8"), "của tôi");
  const out = join(dir, "export");
  exportMarkdown(ctx, out);
  const keep = join(out, "tri-nho", "mem_1234567890.md");
  writeFileSync(keep, "giữ");
  const result = exportMarkdown(as(ctx, PHONE), out);
  assert.equal(result.removed, 1);
  assert.equal(readFileSync(keep, "utf8"), "giữ");
  assert.ok(!existsSync(join(out, "tri-nho", m.id + ".md")));
  writeFileSync(join(out, ".aio-manifest.json"), JSON.stringify({ version: 1, files: ["../tri-nho/" + m.id + ".md"] }));
  assert.throws(() => exportMarkdown(ctx, out), { code: "INVALID" });
  assert.equal(readFileSync(path, "utf8"), "của tôi");
});

test("replacing a file waits for whoever holds it, and still fails when it cannot be done", async t => {
  const { replaceFile } = await import("../src/core/replace.ts");
  const dir = folder(t);
  writeFileSync(join(dir, "a"), "cũ");
  writeFileSync(join(dir, "b"), "mới");
  replaceFile(join(dir, "b"), join(dir, "a"));
  assert.equal(readFileSync(join(dir, "a"), "utf8"), "mới");
  assert.throws(() => replaceFile(join(dir, "khong-co"), join(dir, "a")), { code: "ENOENT" });
  assert.equal(readFileSync(join(dir, "a"), "utf8"), "mới");
});
