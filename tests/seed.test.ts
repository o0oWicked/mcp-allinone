import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectResolve, projectSources } from "../src/core/project.ts";
import { seedProjects } from "../src/core/seed.ts";
import { as, makeCtx, PHONE } from "./helpers.ts";

test("seeding creates, updates by name, repeats without change and never lowers a label", t => {
  const dir = mkdtempSync(join(tmpdir(), "aio-seed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "projects.yaml");
  const ctx = makeCtx();
  const load = (text: string) => { writeFileSync(file, text); return seedProjects(ctx, file); };
  const one = "- ten: Truyện Tranh\n  biet_danh: [comic]\n  nhan: noi_bo\n  nguon:\n    - loai: folder\n      duong_dan: 'C:\\X\\Truyen'\n";
  assert.throws(() => seedProjects(ctx, file), /projects.example/);
  assert.deepEqual(load(one).them, ["Truyện Tranh"]);
  assert.deepEqual(load(one).giu_nguyen, ["Truyện Tranh"]);
  const p = projectResolve(ctx, "comic");
  assert.equal(p.revision, 1);
  assert.deepEqual(projectSources(ctx, p.id).map(s => s.path), ["C:\\X\\Truyen"]);
  assert.deepEqual(load(one.replace("noi_bo", "khach_hang")).sua, ["Truyện Tranh"]);
  assert.throws(() => projectResolve(as(ctx, PHONE), "comic"), { code: "NOT_FOUND" });
  assert.throws(() => load(one), /hạ nhãn/);
  assert.throws(() => load("- ten: A\n  nhan: noi_bo\n  la: 1\n"), /sai ở 0/);
  assert.throws(() => load("- ten: A\n"), /0\.nhan/);
});
