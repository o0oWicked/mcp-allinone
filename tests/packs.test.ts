import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contextGet } from "../src/core/context.ts";
import { memoryRecord } from "../src/core/memory.ts";
import { loadPacks } from "../src/core/packs.ts";
import { PACKS } from "../src/core/types.ts";
import { workOpen } from "../src/core/work.ts";
import { makeCtx } from "./helpers.ts";

test("all design packs validate, only selected checks appear last and fit the budget", () => {
  const packs = loadPacks(join(import.meta.dirname, "../packs"));
  assert.deepEqual(packs.map(p => p.ma).sort(), [...PACKS].sort());
  const ctx = makeCtx();
  const work_id = workOpen(ctx, { title: "Chương 1", goal: "Duyệt", packs: ["code", "viet_truyen"] }).work.id;
  memoryRecord(ctx, { kind: "bai_hoc", scope_work: work_id, body: "Giữ mốc thời gian" });
  const { text } = contextGet(ctx, { work_id });
  assert.ok(text.indexOf("Kiểm trước khi giao") > text.indexOf("Giữ mốc thời gian"));
  for (const p of packs) for (const line of p.kiem) assert.equal(text.includes(line), ["code", "viet_truyen"].includes(p.ma));
  const prefix = text.split("\n> Kiểm trước khi giao")[0]!;
  const tight = contextGet(ctx, { work_id, budget: prefix.length });
  assert.equal(tight.text, prefix);
  assert.ok(tight.omitted_count > 0);
  assert.match(tight.next!, /tieu_chi/);
});

test("configuration errors identify the file, do not suppress context or other packs", t => {
  const home = mkdtempSync(join(tmpdir(), "aio-packs-"));
  const previous = process.env.AIO_HOME;
  process.env.AIO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.AIO_HOME;
    else process.env.AIO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const dir = join(home, "packs");
  for (const name of ["code", "chung"]) mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, "chung", "pack.yaml"), "ma: chung\nten: Chung\nnguon: [a]\nnho_rieng: [b]\nkiem: [Đã ổn chưa?]\ngiong: [c]");
  const ctx = makeCtx();
  const work_id = workOpen(ctx, { title: "Bài", goal: "Chốt", packs: ["code", "chung"] }).work.id;
  for (const yaml of ["[", "ma: code\nkiem: 42", "ma: chung\nten: A\nnguon: [a]\nnho_rieng: [b]\nkiem: [c]\ngiong: [d]"]) {
    writeFileSync(join(dir, "code", "pack.yaml"), yaml);
    assert.throws(() => loadPacks(dir), { code: "INVALID", message: /code[\\/]pack\.yaml/ });
    const { text } = contextGet(ctx, { work_id });
    assert.match(text, /Chốt/);
    assert.match(text, /code\/pack\.yaml/);
    assert.match(text, /Đã ổn chưa/);
  }
});
