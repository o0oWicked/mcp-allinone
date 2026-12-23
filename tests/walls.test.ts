// One test for each hole found by the review of 2026-12-23.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { documentCreate } from "../src/adapters/docgen.ts";
import { workspaceInspect } from "../src/adapters/files.ts";
import { gitChanges } from "../src/adapters/history.ts";
import { commandRun, workerStart } from "../src/adapters/run.ts";
import { fileChange, fileUndo } from "../src/adapters/write.ts";
import { loadSetup, offLimits } from "../src/core/cards.ts";
import { sha256 } from "../src/core/db.ts";
import { maskSecrets } from "../src/core/text.ts";
import { as, LOCAL, makeCtx } from "./helpers.ts";

function fixture(t: TestContext, folders: Record<string, string>, map = "") {
  const base = mkdtempSync(join(tmpdir(), "aio-walls-"));
  const home = join(base, "nha");
  mkdirSync(home);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
    return sha256(Buffer.from(text));
  };
  for (const path of Object.keys(folders)) mkdirSync(join(home, path), { recursive: true });
  put("config/workspaces.yaml", Object.entries(folders).map(([path, rest]) =>
    `- { ten: ${path.split("/").at(-1)}, duong_dan: '${join(home, path)}', ${rest} }\n`).join(""));
  put("config/ban-do.yaml", map);
  const ctx = makeCtx({ path: join(base, "aio", "data", "aio.db"), workspaces: [] });
  const load = () => { ctx.workspaces = loadSetup(home).workspaces; };
  load();
  t.after(() => { ctx.db.close(); rmSync(base, { recursive: true, force: true, maxRetries: 10 }); });
  const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", join(home, repo), "-c", "user.name=a", "-c", "user.email=a@example.invalid", ...args], { encoding: "utf8" }).trim();
  return { home, ctx, put, load, git, change: (...changes: object[]) => fileChange(ctx, { changes: changes as never }) };
}
const NOI_BO = "quyen: [doc, sua, chay], nhan: noi_bo";
const no = (code: string, pattern = /./) => (e: { code?: string; message: string }) => e.code === code && pattern.test(e.message);

test("an edit cannot touch a masked line, and the answer does not tell a right guess from a wrong one", t => {
  const f = fixture(t, { a: NOI_BO });
  const body = "port = 1\r\npassword = 'S3cretPa55'\r\ncuối\r\n";
  const expected_hash = f.put("a/x.ini", body);
  const edit = (...edits: [string, string][]) => f.change({ workspace: "a", path: "x.ini", action: "sua", expected_hash, edits: edits.map(([old, next]) => ({ old, new: next })) });
  assert.throws(() => edit(["password = ", "ghi chu "]), no("INVALID", /xuất hiện 0 lần/));
  const say = (guess: string) => { try { edit([guess, "z"], ["khong-co", "z"]); return ""; } catch (e) { return (e as Error).message; } };
  assert.equal(say("password = 'S"), say("password = 'X"));
  assert.throws(() => edit(["1\npassword", "1\nx"]), no("INVALID"), "nor from the line above");
  edit(["port = 1", "port = 2"], ["cuối", "hết"]);
  assert.equal(readFileSync(join(f.home, "a/x.ini"), "utf8"), "port = 2\r\npassword = 'S3cretPa55'\r\nhết\r\n");
});

test("masking stays fast on hostile text and still finds tokens", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpM";
  assert.equal(maskSecrets(`a ${jwt} x-${jwt};`), "a [đã che] x-[đã che];");
  assert.equal(maskSecrets("https://a-long-subdomain.example-domain.something-long/x"), "https://a-long-subdomain.example-domain.something-long/x");
  const from = performance.now();
  for (const unit of ["eyJ-", "eyJaaaaaaaaaaaa.", "password=", "token=\""]) maskSecrets(unit.repeat(500_000 / unit.length));
  assert.ok(performance.now() - from < 3000);
});

test("git_changes hides what became or came from a closed place", t => {
  const f = fixture(t, { a: `${NOI_BO}, an: [runtime]` });
  f.git("a", "init", "-q");
  f.put("a/khach", "file cũ\n"); f.put("a/cauhinh.txt", "MAT-VIEC-KIN\n"); f.put("a/giu.txt", "một\n");
  f.git("a", "add", "-A"); f.git("a", "commit", "-qm", "một");
  rmSync(join(f.home, "a/khach"));
  f.put("a/khach/.env", "LO-ENV\n"); f.put("a/khach/runtime/db.txt", "LO-DB\n"); f.put("a/khach/thuong.txt", "xem được\n"); f.put("a/giu.txt", "hai\n");
  mkdirSync(join(f.home, "a/runtime"));
  renameSync(join(f.home, "a/cauhinh.txt"), join(f.home, "a/runtime/cauhinh.txt"));
  f.git("a", "add", "-A");
  const check = (commit: string) => {
    const r = gitChanges(f.ctx, { workspace: "a", commit });
    assert.doesNotMatch(r.text!, /LO-|MAT-VIEC/);
    assert.match(r.text!, /xem được/);
    assert.deepEqual(r.files!.map((x) => [x.path, x.status]), [["giu.txt", "sửa"], ["khach/thuong.txt", "thêm"]]);
    assert.ok(r.omitted_count >= 4);
  };
  check("dang_sua");
  f.git("a", "commit", "-qm", "hai");
  check(f.git("a", "rev-parse", "HEAD"));
});

test("git_changes refuses a repository that borrows from another one", t => {
  const f = fixture(t, { a: NOI_BO, b: NOI_BO });
  for (const d of ["a", "b"]) f.git(d, "init", "-q");
  for (const file of ["commondir", "objects/info/alternates"]) {
    f.put(`a/.git/${file}`, "../../b/.git\n");
    assert.throws(() => gitChanges(f.ctx, { workspace: "a" }), no("FORBIDDEN", /trỏ ra ngoài/), file);
    rmSync(join(f.home, "a/.git", file));
  }
});

test("a folder declared inside another is changed under its own name only", async t => {
  const f = fixture(t, { tong: NOI_BO, "tong/sub": "quyen: [doc], nhan: noi_bo" });
  assert.throws(() => f.change({ workspace: "tong", path: "sub/a.md", action: "tao", text: "x" }), no("FORBIDDEN", /workspace "sub"/));
  await assert.rejects(commandRun(f.ctx, { workspace: "tong", path: "sub", argv: ["node", "-v"] }), no("FORBIDDEN", /workspace "sub"/));
  f.change({ workspace: "tong", path: "subx/a.md", action: "tao", text: "x" });
});

test("undo stops at a place the user has closed since, except from the user's own page", t => {
  const map = (mode: string) => `giay:\n  ngan:\n    Nhap: { vai_tro: dang_lam, sua: ${mode}, chua: Nháp }\n`;
  const f = fixture(t, { giay: NOI_BO }, map("thang"));
  const done = f.change({ workspace: "giay", path: "Nhap/a.md", action: "tao", text: "x" });
  f.put("config/ban-do.yaml", map("khong"));
  f.load();
  assert.throws(() => fileUndo(f.ctx, { change_id: done.change_id }), no("FORBIDDEN", /không cho sửa/));
  fileUndo(as(f.ctx, { ...LOCAL, name: "console" }), { change_id: done.change_id });
});

test("who may not see every folder may not run anything, and no command names a locked folder or sits above ERP", async t => {
  const f = fixture(t, { ma: NOI_BO, mau: "quyen: [doc], nhan: noi_bo, chi_doc: true", khach: "quyen: [doc], nhan: khach_hang" });
  const low = as(f.ctx, { ...LOCAL, maxLabel: "noi_bo" });
  await assert.rejects(commandRun(low, { workspace: "ma", argv: ["node", "-v"] }), no("FORBIDDEN", /cả ổ đĩa/));
  await assert.rejects(workerStart(low, { workspace: "ma", task: "x" }), no("FORBIDDEN", /cả ổ đĩa/));
  for (const path of [join(f.home, "mau", "a.txt"), join(f.home, "mau").toUpperCase().replaceAll("\\", "//")])
    await assert.rejects(commandRun(f.ctx, { workspace: "ma", argv: ["cmd", "/c", `type ${path}`] }), no("FORBIDDEN", /"mau" đang khóa/));
  mkdirSync(join(f.home, "ma/a/b/BravoDemo"), { recursive: true });
  await assert.rejects(commandRun(f.ctx, { workspace: "ma", argv: ["node", "-v"] }), no("FORBIDDEN", /a\/b\/BravoDemo/));
});

test("a job that rewrote an add-only file is reported, one that added a file is not", t => {
  const f = fixture(t, { ma: NOI_BO }, "ma:\n  ngan:\n    Nguon: { vai_tro: nguon, sua: them, chua: Số liệu }\n");
  assert.deepEqual(offLimits(f.ctx.workspaces[0]!, [], ["Nguon/cu.csv", "Nguon/moi.csv"], ["Nguon/cu.csv"]), ["Nguon/cu.csv"]);
});

test("letters that only look like the name of a card are refused", t => {
  const f = fixture(t, { a: NOI_BO });
  assert.throws(() => workspaceInspect(f.ctx, { workspace: "a", path: "\u212Aho" }), no("OUTSIDE_WORKSPACE"));
});

test("a template is filled in one pass and refused before it grows too large", t => {
  const f = fixture(t, { a: NOI_BO });
  const make = (name: string, markdown: string) => documentCreate(f.ctx, { workspace: "a", path: name, content: { kind: "word", markdown } } as never);
  make("nhieu.docx", "{{x}}".repeat(20_000));
  const fill = (path: string, template: string, x: string) =>
    documentCreate(f.ctx, { workspace: "a", path, content: { kind: "word_mau", template: { workspace: "a", path: template }, values: { x } } } as never);
  const from = performance.now();
  assert.throws(() => fill("to.docx", "nhieu.docx", "a".repeat(20_000)), no("TOO_LARGE"));
  fill("nho.docx", "nhieu.docx", "ab");
  assert.ok(performance.now() - from < 5000, String(performance.now() - from));
});
