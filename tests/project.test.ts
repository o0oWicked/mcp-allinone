import assert from "node:assert/strict";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import { test } from "node:test";
import { AioError } from "../src/core/errors.ts";
import { projectList, projectResolve, projectSave, projectSources } from "../src/core/project.ts";
import { as, makeCtx, PHONE } from "./helpers.ts";

const code = (c: string) => (e: unknown) => e instanceof AioError && e.code === c;

test("creates with safe defaults and resolves by id, name and alias without accents", () => {
  const ctx = makeCtx();
  const { project } = projectSave(ctx, { name: "Truyện Tranh", aliases: ["MucMay", "truyen tranh"] });
  assert.equal(project.label, "noi_bo");
  assert.equal(project.status, "hoat_dong");
  assert.equal(project.revision, 1);
  assert.deepEqual(project.aliases, ["MucMay"], "an alias equal to the name is dropped");
  for (const key of [project.id, "truyen tranh", "  TRUYỆN   TRANH ", "mucmay", "muc may", "truyen-tranh"])
    assert.equal(projectResolve(ctx, key).id, project.id, key);
  assert.throws(() => projectResolve(ctx, "Truyện"), code("NOT_FOUND"), "a partial name is not guessed");
  assert.throws(() => projectResolve(ctx, "  "), code("NOT_FOUND"));
});

test("two loose matches are ambiguous and list the candidates", () => {
  const ctx = makeCtx();
  projectSave(ctx, { name: "Muc May" });
  projectSave(ctx, { name: "Muc-May" });
  assert.equal(projectResolve(ctx, "muc may").name, "Muc May", "an exact match wins");
  assert.throws(() => projectResolve(ctx, "mucmay"), (e) =>
    e instanceof AioError && e.code === "AMBIGUOUS" && (e.detail.candidates as unknown[]).length === 2);
});

test("names and aliases are unique across all projects after folding", () => {
  const ctx = makeCtx();
  projectSave(ctx, { name: "Đồ Án", aliases: ["DA1"] });
  assert.throws(() => projectSave(ctx, { name: "do an" }), code("INVALID"));
  assert.throws(() => projectSave(ctx, { name: "Khác", aliases: ["da1"] }), code("INVALID"));
  const { project } = projectSave(ctx, { name: "Khác" });
  assert.throws(() => projectSave(ctx, { project_id: project.id, expected_revision: 1, aliases: ["ĐỒ ÁN"] }), code("INVALID"));
  assert.throws(() => projectSave(ctx, {}), code("INVALID"), "a new project needs a name");
  assert.equal(projectList(ctx).items.length, 2);
});

test("updates need the current revision and keep what was not sent", () => {
  const ctx = makeCtx();
  const { project } = projectSave(ctx, { name: "A", goal: "Làm A", aliases: ["a2"], review_every_days: 7 });
  assert.throws(() => projectSave(ctx, { project_id: project.id, goal: "x" }), code("STALE_REVISION"));
  const next = projectSave(ctx, { project_id: project.id, expected_revision: 1, status: "tam_gac" }).project;
  assert.equal(next.revision, 2);
  assert.equal(next.goal, "Làm A");
  assert.deepEqual(next.aliases, ["a2"]);
  assert.equal(next.review_every_days, 7);
  assert.throws(() => projectSave(ctx, { project_id: project.id, expected_revision: 1, goal: "cũ" }), (e) =>
    e instanceof AioError && e.code === "STALE_REVISION" && (e.detail.current as { revision: number }).revision === 2);
  assert.throws(() => projectSave(ctx, { project_id: "prj_none", expected_revision: 1 }), code("NOT_FOUND"));
  assert.throws(() => projectSave(ctx, { project_id: project.id, expected_revision: 2, review_every_days: 0 }), code("INVALID"));
});

test("sources are replaced as a set and must be full paths", () => {
  const ctx = makeCtx();
  const { project } = projectSave(ctx, { name: "A", sources: [{ kind: "repo", path: "C:\\x" }, { kind: "doc", path: "https://example.invalid/d" }] });
  assert.equal(projectSources(ctx, project.id).length, 2);
  projectSave(ctx, { project_id: project.id, expected_revision: 1, sources: [{ kind: "folder", path: "C:\\y" }] });
  assert.deepEqual(projectSources(ctx, project.id).map((s) => s.path), ["C:\\y"]);
  assert.throws(() => projectSave(ctx, { project_id: project.id, expected_revision: 2, sources: [{ kind: "repo", path: "x/y" }] }), code("INVALID"));
  assert.equal(projectResolve(ctx, "A").revision, 2, "a rejected save changes nothing");
});

test("a phone client sees no khach_hang project", () => {
  const ctx = makeCtx();
  const secret = projectSave(ctx, { name: "Khách Bí Mật", label: "khach_hang" }).project;
  projectSave(ctx, { name: "Công khai" });
  const phone = as(ctx, PHONE);
  const list = projectList(phone);
  assert.deepEqual(list.items.map((p) => p.name), ["Công khai"]);
  assert.equal(list.omitted_count, 1);
  assert.ok(list.omitted_reason.length);
  assert.throws(() => projectResolve(phone, "Khách Bí Mật"), code("NOT_FOUND"));
  for (const run of [() => projectResolve(phone, secret.id), () => projectSave(phone, { project_id: secret.id, expected_revision: 1 })])
    assert.throws(run, (e) => e instanceof AioError && e.code === "FORBIDDEN" && !/Bí Mật/.test(e.message + JSON.stringify(e.detail)));
  assert.throws(() => projectSave(phone, { name: "khach bi mat" }), (e) =>
    e instanceof AioError && e.code === "INVALID" && !e.message.includes("Khách Bí Mật"));
});

test("labels cannot be lowered, and raising one reaches what was derived", () => {
  const ctx = makeCtx();
  const { project } = projectSave(ctx, { name: "A" });
  const at = "2026-12-01T00:00:00.000Z";
  ctx.db.prepare("INSERT INTO work(id,title,goal,status,risk,packs,project_id,label,created_at,updated_at) VALUES('w1','t','g','mo','R0','[]',?,'noi_bo',?,?)").run(project.id, at, at);
  ctx.db.prepare("INSERT INTO note(id,raw,client,work_id,status,label,created_at) VALUES('n1','r','x','w1','da_gan','noi_bo',?)").run(at);
  ctx.db.prepare("INSERT INTO memory(id,kind,body,said_by,status,label,scope_work,created_at,updated_at) VALUES('m1','su_that','b','ai','ung_vien','noi_bo','w1',?,?)").run(at, at);
  projectSave(ctx, { project_id: project.id, expected_revision: 1, label: "khach_hang" });
  for (const table of ["work", "note", "memory"])
    assert.equal((ctx.db.prepare(`SELECT label FROM ${table}`).get() as { label: string }).label, "khach_hang", table);
  assert.throws(() => projectSave(ctx, { project_id: project.id, expected_revision: 2, label: "noi_bo" }), code("INVALID"));
});

test("op_id replays the first result; events carry no text", () => {
  const ctx = makeCtx();
  const first = projectSave(ctx, { op_id: "o1", name: "A", goal: "mục tiêu riêng tư" });
  assert.deepEqual(projectSave(ctx, { op_id: "o1", name: "A", goal: "mục tiêu riêng tư" }), first);
  assert.throws(() => projectSave(ctx, { op_id: "o1", name: "B" }), code("OP_ID_REUSED"));
  const events = ctx.db.prepare("SELECT detail FROM event").all() as { detail: string }[];
  assert.equal(events.length, 1);
  assert.doesNotMatch(events[0]!.detail, /riêng tư/);
});

test("a source may not be a drive root, the user folder or above it, or a secret folder; old ones stay readable", () => {
  const ctx = makeCtx();
  const bad = [parse(homedir()).root, homedir(), homedir().toUpperCase() + "\\", dirname(homedir()), join(homedir(), ".codex"), join(homedir(), ".ssh", "x")];
  for (const path of bad)
    for (const kind of ["folder", "repo", "worktree"] as const)
      assert.throws(() => projectSave(ctx, { name: "Rộng", sources: [{ kind, path }] }), code("INVALID"), `${kind} ${path}`);
  assert.equal(projectList(ctx).items.length, 0, "a refused save creates nothing");

  const { project } = projectSave(ctx, { name: "Cũ", sources: [{ kind: "folder", path: "C:\\y" }] });
  ctx.db.prepare("UPDATE project_source SET path=? WHERE project_id=?").run(homedir(), project.id);
  assert.deepEqual(projectSources(ctx, project.id).map((s) => s.path), [homedir()]);
  // Editing such a project sends its sources back unchanged.
  projectSave(ctx, { project_id: project.id, expected_revision: 1, goal: "x", sources: [{ kind: "folder", path: homedir() }] });
  assert.throws(() => projectSave(ctx, { project_id: project.id, expected_revision: 2, sources: [{ kind: "repo", path: homedir() }] }), code("INVALID"));
});
