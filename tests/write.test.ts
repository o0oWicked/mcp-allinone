import assert from "node:assert/strict";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync,
  truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fileRead, locateFolder } from "../src/adapters/files.ts";
import { type Change, fileChange, fileUndo, pruneChanges } from "../src/adapters/write.ts";
import { sha256 } from "../src/core/db.ts";
import type { Ctx, Right } from "../src/core/types.ts";
import { workOpen } from "../src/core/work.ts";
import { as, makeCtx, PHONE } from "./helpers.ts";

const temps: string[] = [];
const open: Ctx[] = [];
after(() => {
  for (const ctx of open) ctx.db.close();
  for (const t of temps) rmSync(t, { recursive: true, force: true, maxRetries: 10 });
});

/** base/home is AIO home (with the ledger), base/ws the workspace, base/outside must stay as it is. */
function fixture(files: Record<string, string | Uint8Array> = {}, rights: Right[] = ["doc", "sua"]) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "aio-write-")));
  temps.push(base);
  const root = join(base, "ws");
  const home = join(base, "home");
  const outside = join(base, "outside");
  for (const dir of [root, outside, join(home, "data")]) mkdirSync(dir, { recursive: true });
  put(outside, "o.txt", "OUTSIDE\n");
  for (const [name, content] of Object.entries(files)) put(root, name, content);
  const ctx = makeCtx({ path: join(home, "data", "aio.db"), workspaces: [{ name: "w", path: root, rights, label: "noi_bo" }] });
  open.push(ctx);
  return { base, root, home, outside, ctx };
}
function put(root: string, name: string, content: string | Uint8Array): void {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), content);
}
type F = ReturnType<typeof fixture>;
const text = (f: F, path: string) => readFileSync(join(f.root, path), "utf8");
const hash = (f: F, path: string) => sha256(readFileSync(join(f.root, path)));
const has = (f: F, path: string) => existsSync(join(f.root, path));
const change = (f: F, ...changes: Change[]) => fileChange(f.ctx, { changes });
const tao = (path: string, content = "x"): Change => ({ workspace: "w", path, action: "tao", text: content });
const sua = (f: F, path: string, ...edits: [string, string][]): Change =>
  ({ workspace: "w", path, action: "sua", expected_hash: hash(f, path), edits: edits.map(([old, next]) => ({ old, new: next })) });
const thay = (f: F, path: string, content: string): Change => ({ workspace: "w", path, action: "thay", expected_hash: hash(f, path), text: content });
const xoa = (f: F, path: string): Change => ({ workspace: "w", path, action: "xoa", expected_hash: hash(f, path) });
const chuyen = (f: F, path: string, to: string): Change => ({ workspace: "w", path, action: "chuyen", expected_hash: hash(f, path), to });

/** Every file and folder below a directory, to prove that nothing else appeared or vanished. */
const tree = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).map((p) => p.replaceAll("\\", "/")).sort();
const stored = (f: F) => (existsSync(join(f.home, "data", "changes")) ? readdirSync(join(f.home, "data", "changes")) : []);

function refused(work: () => unknown, code: string, message?: RegExp, label = ""): Error {
  let caught: (Error & { code?: string }) | undefined;
  try {
    work();
  } catch (e) {
    caught = e as Error & { code?: string };
  }
  assert.ok(caught, `${label} was not refused`);
  assert.equal(caught.code, code, `${label} ${caught.message}`);
  if (message) assert.match(caught.message, message, label);
  return caught;
}

test("create, edit, replace, move and delete in one change, with hashes that file_read agrees with", () => {
  const f = fixture({ "a.txt": "một\nhai\n", "b.txt": "cũ", "c.txt": "chuyển tôi", "d.txt": "xoá tôi" });
  const r = change(f, tao("moi/sau/e.txt", "dòng 1\ndòng 2\n"), sua(f, "a.txt", ["hai", "HAI"]), thay(f, "b.txt", "mới"), chuyen(f, "c.txt", "kho/c2.txt"), xoa(f, "d.txt"));
  assert.match(r.change_id, /^chg_[0-9a-f]{10}$/);
  assert.equal(text(f, "moi/sau/e.txt"), "dòng 1\ndòng 2\n");
  assert.equal(text(f, "a.txt"), "một\nHAI\n");
  assert.equal(text(f, "b.txt"), "mới");
  assert.equal(text(f, "kho/c2.txt"), "chuyển tôi");
  assert.deepEqual([has(f, "c.txt"), has(f, "d.txt")], [false, false]);
  assert.deepEqual(r.files.map((x) => [x.path, x.action, x.hash === null, x.lines]), [
    ["moi/sau/e.txt", "tao", false, 2], ["a.txt", "sua", false, 2], ["b.txt", "thay", false, 1],
    ["c.txt", "chuyen", true, undefined], ["kho/c2.txt", "chuyen", false, undefined], ["d.txt", "xoa", true, undefined],
  ]);
  for (const file of r.files.filter((x) => x.hash))
    assert.equal(fileRead(f.ctx, { files: [{ workspace: "w", path: file.path }] }).files[0]!.hash, file.hash);
  assert.match(r.readback, /Đã kiểm: đọc lại trên đĩa, 4 file khớp.*2 file đã xoá/);
  assert.equal(readdirSync(f.root, { recursive: true }).some((p) => String(p).includes(".aio-")), false, "no temp file left");
  const event = f.ctx.db.prepare("SELECT detail FROM event WHERE tool='file_change'").get() as { detail: string };
  assert.match(event.detail, /kho\/c2\.txt/);
  assert.doesNotMatch(event.detail, /chuyển tôi|dòng 1/, "paths and hashes only");
});

test("a stale hash is a conflict that names the current one, and nothing is changed", () => {
  const f = fixture({ "a.txt": "mới hơn" });
  const stale = { workspace: "w", path: "a.txt", action: "thay" as const, expected_hash: sha256("cũ"), text: "đè" };
  const e = refused(() => change(f, tao("b.txt"), stale), "STALE_REVISION", new RegExp(hash(f, "a.txt"))) as Error & { detail: { current_hash: string } };
  assert.equal(e.detail.current_hash, hash(f, "a.txt"));
  assert.deepEqual([text(f, "a.txt"), has(f, "b.txt")], ["mới hơn", false]);
});

test("sua: each old must occur exactly once at the time, and BOM, encoding and line endings stay", () => {
  const f = fixture({
    "crlf.txt": "\uFEFFmột\r\nhai\r\nba\r\n", "u16.txt": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("xin chào\r\n", "utf16le")]),
    "tron.txt": "a\r\nb\nc\r\n", "lap.txt": "aaa x x",
  });
  change(f, sua(f, "crlf.txt", ["một\nhai", "1\n2"], ["2\nba", "2\nba\nbốn"]), sua(f, "u16.txt", ["chào", "Chào"]), sua(f, "tron.txt", ["b", "B"]));
  assert.equal(text(f, "crlf.txt"), "\uFEFF1\r\n2\r\nba\r\nbốn\r\n");
  assert.deepEqual([...readFileSync(join(f.root, "u16.txt"))], [0xff, 0xfe, ...Buffer.from("xin Chào\r\n", "utf16le")]);
  assert.equal(text(f, "tron.txt"), "a\r\nB\nc\r\n");
  change(f, thay(f, "crlf.txt", "x\ny\n"));
  assert.equal(text(f, "crlf.txt"), "\uFEFFx\r\ny\r\n");

  refused(() => change(f, sua(f, "lap.txt", ["x", "y"])), "INVALID", /sửa số 1.*2 lần/);
  refused(() => change(f, sua(f, "lap.txt", ["aa", "y"])), "INVALID", /2 lần/, "overlapping matches count");
  refused(() => change(f, sua(f, "lap.txt", ["aaa", "A"], ["không có", "y"])), "INVALID", /sửa số 2.*0 lần/);
  refused(() => change(f, sua(f, "lap.txt", ["", "y"])), "INVALID", /trống/);
  refused(() => change(f, sua(f, "lap.txt")), "INVALID");
  assert.equal(text(f, "lap.txt"), "aaa x x");
  change(f, sua(f, "lap.txt", ["aaa", "$& $1"]));
  assert.equal(text(f, "lap.txt"), "$& $1 x x", "the new text is taken literally");
});

test("text that still carries the mask is refused, so a masked read cannot be written back", () => {
  const f = fixture({ "a.ini": "password = hunter2abc\nport = 1\n" });
  const seen = fileRead(f.ctx, { files: [{ workspace: "w", path: "a.ini" }] }).files[0]!.text;
  assert.match(seen, /\[đã che\]/);
  for (const c of [thay(f, "a.ini", seen), tao("b.ini", seen), sua(f, "a.ini", ["port = 1", seen])])
    refused(() => change(f, c), "INVALID", /đã che/);
  refused(() => change(f, sua(f, "a.ini", ["password = [đã che]", "x"])), "INVALID", /Dòng có "\[đã che\]" thì không sửa được/);
  change(f, sua(f, "a.ini", ["port = 1", "port = 2"]));
  assert.equal(text(f, "a.ini"), "password = hunter2abc\nport = 2\n");
});

test("what cannot be written as text is refused", () => {
  const f = fixture({ "anh.bin": Buffer.from([0, 1, 2]), "a.docx": "x", "xuat.xls": "<table/>", "a.txt": "a" });
  refused(() => change(f, thay(f, "anh.bin", "x")), "INVALID", /nhị phân/);
  refused(() => change(f, thay(f, "a.docx", "x")), "INVALID", /document_create/);
  for (const name of ["b.docx", "b.XLSX", "b.pdf", "b.doc"]) refused(() => change(f, tao(name)), "INVALID", /không tạo bằng chữ/, name);
  refused(() => change(f, tao("b.txt", "a\0b")), "INVALID", /không ghi được/);
  refused(() => change(f, tao("b.txt", "\uD800")), "INVALID", /không ghi được/);
  refused(() => change(f, tao("a.txt")), "INVALID", /đã có/);
  refused(() => change(f, thay(f, "a.txt", "y"), xoa(f, "a.txt")), "INVALID", /hai lần/);
  refused(() => change(f, chuyen(f, "a.txt", "anh.bin")), "INVALID", /Đã có/);
  refused(() => change(f, chuyen(f, "a.txt", "A.TXT")), "INVALID", /cùng một file/);
  refused(() => change(f, { workspace: "w", path: "khong.txt", action: "xoa", expected_hash: "x" }), "NOT_FOUND");
  refused(() => change(f, { workspace: "w", path: "a.txt", action: "nen", expected_hash: hash(f, "a.txt"), to: "z.txt" } as unknown as Change), "INVALID", /Không có action/);
  refused(() => change(f), "INVALID", /1 đến 20/);
  refused(() => change(f, ...Array.from({ length: 21 }, (_, i) => tao(`${i}.txt`))), "INVALID", /1 đến 20/);
  refused(() => change(f, tao("to.txt", "a".repeat(20 * 1024 * 1024 + 1))), "TOO_LARGE");
  assert.deepEqual(tree(f.root), ["a.docx", "a.txt", "anh.bin", "xuat.xls"]);
  change(f, thay(f, "xuat.xls", "<table></table>"));
});

test("hostile paths are refused for writing, and nothing appears anywhere", () => {
  const f = fixture({ "a.txt": "a", "src/b.txt": "b", ".git/config": "[core]", "that/x.txt": "x" });
  symlinkSync(f.outside, join(f.root, "ra-ngoai"), "junction");
  symlinkSync(join(f.root, ".git"), join(f.root, "lien-git"), "junction");
  symlinkSync(join(f.base, "khong-co"), join(f.root, "hong"), "junction");
  linkSync(join(f.outside, "o.txt"), join(f.root, "cung.txt"));
  const before = [tree(f.root).filter((p) => !p.startsWith("ra-ngoai/")), tree(f.outside)];
  const cases: [string, string][] = [
    ["", "INVALID"], [".", "INVALID"], ["..\\x.txt", "OUTSIDE_WORKSPACE"], ["src/../../x.txt", "OUTSIDE_WORKSPACE"], ["/x.txt", "OUTSIDE_WORKSPACE"],
    ["\\\\server\\share\\x", "OUTSIDE_WORKSPACE"], ["C:\\x.txt", "OUTSIDE_WORKSPACE"], ["a.txt:stream", "OUTSIDE_WORKSPACE"], ["a.txt::$DATA", "OUTSIDE_WORKSPACE"],
    ["CON", "OUTSIDE_WORKSPACE"], ["src/nul.txt", "OUTSIDE_WORKSPACE"], ["x.", "OUTSIDE_WORKSPACE"], ["x ", "OUTSIDE_WORKSPACE"], ["a\nb", "OUTSIDE_WORKSPACE"],
    ["a|b", "OUTSIDE_WORKSPACE"], ["ra-ngoai/x.txt", "OUTSIDE_WORKSPACE"], ["ra-ngoai/o.txt", "OUTSIDE_WORKSPACE"], ["hong/x.txt", "OUTSIDE_WORKSPACE"],
    [".git/config", "SECRET_FILE"], [".git/hooks/pre-commit", "FORBIDDEN"], [".GIT/x", "FORBIDDEN"], ["sub/.git", "FORBIDDEN"], ["lien-git/x", "FORBIDDEN"],
    [".claude/settings.json", "SECRET_FILE"], [".Codex/config.toml", "SECRET_FILE"], [".gemini/x", "SECRET_FILE"], [".mcp.json", "FORBIDDEN"],
    [".vscode/tasks.json", "FORBIDDEN"], [".husky/pre-commit", "FORBIDDEN"], [".cursor/rules", "FORBIDDEN"], ["CLAUDE.md", "FORBIDDEN"],
    ["claude.local.md", "FORBIDDEN"], ["sub/agents.MD", "FORBIDDEN"], ["AGENTS.override.md", "FORBIDDEN"], ["GEMINI.md", "FORBIDDEN"],
    [".env", "SECRET_FILE"], [".env.local", "SECRET_FILE"], ["id_rsa", "SECRET_FILE"], ["my-secret.txt", "SECRET_FILE"], [".ssh/authorized_keys", "SECRET_FILE"],
    ["GIT~1/config", "SECRET_FILE"], ["CLAUDE~1.MD", "SECRET_FILE"], ["that", "INVALID"], ["a.txt/x", "INVALID"],
    ["data/changes/chg_0000000000/manifest.json", "SECRET_FILE"],
  ];
  for (const [path, code] of cases) {
    refused(() => change(f, tao(path)), code, undefined, JSON.stringify(path));
    refused(() => change(f, { workspace: "w", path: "a.txt", action: "chuyen", expected_hash: hash(f, "a.txt"), to: path }), code, undefined, `move to ${JSON.stringify(path)}`);
  }
  refused(() => change(f, { workspace: "w", path: "cung.txt", action: "thay", expected_hash: sha256("OUTSIDE\n"), text: "đè" }), "OUTSIDE_WORKSPACE", /liên kết cứng/);
  assert.deepEqual([tree(f.root).filter((p) => !p.startsWith("ra-ngoai/")), tree(f.outside)], before);
  assert.equal(readFileSync(join(f.outside, "o.txt"), "utf8"), "OUTSIDE\n");
  assert.deepEqual(stored(f), []);
});

test("AIO never writes its own settings, ledger or code, wherever its home is", () => {
  const f = fixture();
  // A workspace that holds AIO home: its own parts stay closed, a project folder beside them does not.
  f.ctx.workspaces.push({ name: "ca", path: f.base, rights: ["doc", "sua"], label: "noi_bo" });
  for (const path of ["home/config/x.yaml", "home/data/aio.db.bak", "home/data/x/y.txt", "home/src/x.ts", "home/node_modules/x/i.js", "home/packs/p.md", "home/tools/t.mjs", "home/AIO.cmd", "home/package.json", "HOME/CONFIG/x.yaml"])
    refused(() => fileChange(f.ctx, { changes: [{ workspace: "ca", path, action: "tao", text: "x" }] }), "FORBIDDEN", /của chính nó/, path);
  fileChange(f.ctx, { changes: [{ workspace: "ca", path: "home/ghi-chu/a.txt", action: "tao", text: "được" }] });
  // The installed code, whatever home the ledger is in. A delete with a wrong hash: it could not write even if the wall failed.
  const code = realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));
  f.ctx.workspaces.push({ name: "ma", path: code, rights: ["doc", "sua"], label: "noi_bo" });
  for (const path of ["src/khong-co.ts", "config/khong-co.yaml", "packs/khong-co.md", "khong-co-o-goc.txt"])
    refused(() => fileChange(f.ctx, { changes: [{ workspace: "ma", path, action: "xoa", expected_hash: "x" }] }), "FORBIDDEN", /của chính nó/, path);
});

test("ERP-looking folders never take a write, and rights and labels are asked for", () => {
  const f = fixture({ "demo-mcp_projectos-fake/x.txt": "x", "thuong/demo-bravo/y.txt": "y", "thuong/a.txt": "a" });
  refused(() => change(f, tao("moi.txt")), "FORBIDDEN", /ERP/, "a folder holding an ERP-looking child");
  refused(() => change(f, tao("demo-mcp_projectos-fake/z.txt")), "FORBIDDEN", /ERP/);
  refused(() => change(f, tao("thuong/demo-bravo/z.txt")), "FORBIDDEN", /ERP/);
  const clean = fixture({ "a.txt": "a" });
  change(clean, tao("demo-bravo-report.txt"));
  const readOnly = fixture({}, ["doc"]);
  refused(() => change(readOnly, tao("a.txt")), "FORBIDDEN", /chưa bật quyền tạo và sửa/);
  refused(() => fileChange(as(clean.ctx, { ...PHONE, maxLabel: "ca_nhan" }), { changes: [tao("p.txt")] }), "NOT_FOUND", /nhãn/);
  fileChange(as(clean.ctx, PHONE), { changes: [tao("tu-dien-thoai.txt")] });
  assert.equal(has(clean, "tu-dien-thoai.txt"), true, "a phone writes where its label and the folder allow");
  refused(() => fileChange(makeCtx({ workspaces: clean.ctx.workspaces }), { changes: [tao("m.txt")] }), "INVALID", /bộ nhớ/);
});

test("all or nothing: a failure in the middle puts back what was already changed", () => {
  const f = fixture({ "a.txt": "gốc", "xoa.txt": "còn đây", "khoa.txt": "chỉ đọc" });
  const before = tree(f.root);
  // "n/a" is a file in one change and a folder in the other: seen only while writing.
  refused(() => change(f, sua(f, "a.txt", ["gốc", "đã sửa"]), xoa(f, "xoa.txt"), tao("n/a"), tao("n/a/b")), "INVALID", /Chưa file nào bị đổi/);
  assert.deepEqual([tree(f.root), text(f, "a.txt"), text(f, "xoa.txt")], [before, "gốc", "còn đây"]);

  chmodSync(join(f.root, "khoa.txt"), 0o444);
  refused(() => change(f, sua(f, "a.txt", ["gốc", "đã sửa"]), tao("m/moi.txt"), thay(f, "khoa.txt", "x")), "INVALID", /khoa\.txt.*Chưa file nào bị đổi/);
  chmodSync(join(f.root, "khoa.txt"), 0o666);
  assert.deepEqual([tree(f.root), text(f, "a.txt"), text(f, "khoa.txt")], [before, "gốc", "chỉ đọc"]);
  assert.deepEqual(stored(f), [], "nothing was changed, so nothing is kept");
});

test("op_id: a replay writes nothing twice, and the id cannot be reused for something else", () => {
  const f = fixture({ "a.txt": "1" });
  const input = { op_id: "op-1", changes: [sua(f, "a.txt", ["1", "12"])] };
  const first = fileChange(f.ctx, input);
  writeFileSync(join(f.root, "a.txt"), "người dùng sửa");
  assert.deepEqual(fileChange(f.ctx, input), first);
  assert.equal(text(f, "a.txt"), "người dùng sửa");
  refused(() => fileChange(f.ctx, { op_id: "op-1", changes: [tao("b.txt")] }), "OP_ID_REUSED");
  assert.equal(stored(f).length, 1);
});

test("undo puts every kind of change back, removes the folders it made, and can itself be undone", () => {
  const f = fixture({ "a.txt": "a0", "c.txt": "c0", "d.txt": "d0" });
  const start = tree(f.root);
  const r = change(f, tao("moi/e.txt", "e1"), thay(f, "a.txt", "a1"), chuyen(f, "c.txt", "kho/c.txt"), xoa(f, "d.txt"));
  const done = tree(f.root);
  const u = fileUndo(f.ctx, { change_id: r.change_id });
  assert.deepEqual(tree(f.root), start);
  assert.deepEqual([text(f, "a.txt"), text(f, "c.txt"), text(f, "d.txt")], ["a0", "c0", "d0"]);
  assert.match(u.readback, /5 file đã về như trước/);
  refused(() => fileUndo(f.ctx, { change_id: r.change_id }), "INVALID", /đã được hoàn tác/);
  fileUndo(f.ctx, { change_id: u.change_id });
  assert.deepEqual(tree(f.root), done);
  assert.deepEqual([text(f, "moi/e.txt"), text(f, "a.txt"), text(f, "kho/c.txt")], ["e1", "a1", "c0"]);
  refused(() => fileUndo(f.ctx, { change_id: "chg_0000000000" }), "NOT_FOUND");
  refused(() => fileUndo(f.ctx, { change_id: "../../x" }), "NOT_FOUND");
});

test("undo leaves a file that was changed after us, and says which", () => {
  const f = fixture({ "a.txt": "a0", "b.txt": "b0" });
  const r = change(f, thay(f, "a.txt", "a1"), thay(f, "b.txt", "b1"));
  writeFileSync(join(f.root, "b.txt"), "b2 của người dùng");
  const u = fileUndo(f.ctx, { change_id: r.change_id });
  assert.deepEqual([text(f, "a.txt"), text(f, "b.txt")], ["a0", "b2 của người dùng"]);
  assert.deepEqual(u.files.map((x) => x.path), ["a.txt"]);
  assert.match(u.readback, /Giữ nguyên vì đã bị đổi sau đó: b\.txt/);
  const again = change(f, thay(f, "a.txt", "a3"));
  writeFileSync(join(f.root, "a.txt"), "a4");
  refused(() => fileUndo(f.ctx, { change_id: again.change_id }), "STALE_REVISION", /a\.txt/);
  assert.equal(text(f, "a.txt"), "a4");
  f.ctx.workspaces[0]!.rights = ["doc"];
  refused(() => fileUndo(f.ctx, { change_id: again.change_id }), "FORBIDDEN");
});

test("after a crash in the middle, undo finishes from the manifest", () => {
  const f = fixture({ "a.txt": "a0", "b.txt": "b0" });
  const r = change(f, thay(f, "a.txt", "a1"), thay(f, "b.txt", "b1"));
  // What a process killed between the two writes leaves: the second file untouched, its temp file, the manifest open.
  const manifest = join(f.home, "data", "changes", r.change_id, "manifest.json");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace('"state":"xong"', '"state":"dang_ghi"'));
  writeFileSync(join(f.root, "b.txt"), "b0");
  writeFileSync(join(f.root, `.aio-${r.change_id}-1.tmp`), "b1");
  fileUndo(f.ctx, { change_id: r.change_id });
  assert.deepEqual([tree(f.root), text(f, "a.txt"), text(f, "b.txt")], [["a.txt", "b.txt"], "a0", "b0"]);
});

test("the bytes kept for undo cannot be read through a workspace", () => {
  const f = fixture({ "a.txt": "bí số 1" });
  const r = change(f, thay(f, "a.txt", "khác"));
  f.ctx.workspaces.push({ name: "nha", path: f.home, rights: ["doc"], label: "cong_khai" });
  refused(() => fileRead(f.ctx, { files: [{ workspace: "nha", path: `data/changes/${r.change_id}/0.bin` }] }), "SECRET_FILE");
});

test("work_id links the change to the work, and an unknown work stops it before anything is written", () => {
  const f = fixture();
  const { work } = workOpen(f.ctx, { title: "Soạn", goal: "Có file" });
  fileChange(f.ctx, { work_id: work.id, changes: [tao("a.txt")] });
  const event = f.ctx.db.prepare("SELECT object_id FROM event WHERE tool='file_change'").get() as { object_id: string };
  assert.equal(event.object_id, work.id);
  refused(() => fileChange(f.ctx, { work_id: "w_khong_co", changes: [tao("b.txt")] }), "NOT_FOUND");
  assert.equal(has(f, "b.txt"), false);
});

test("old copies are dropped after 30 days or above 500 MB, never the last 20", () => {
  const f = fixture();
  const store = join(f.home, "data", "changes");
  const now = f.ctx.now();
  const day = 86_400_000;
  const id = (n: number) => `chg_${n.toString(16).padStart(10, "0")}`;
  const make = (n: number, age: number, bytes = 0) => {
    put(store, `${id(n)}/manifest.json`, JSON.stringify({ at: now - age * day }));
    if (bytes) {
      writeFileSync(join(store, id(n), "0.bin"), "");
      truncateSync(join(store, id(n), "0.bin"), bytes);
    }
  };
  for (let n = 0; n < 20; n++) make(n, 40 + n);
  assert.equal(pruneChanges(store, now), 0, "the last 20 stay however old");
  make(20, 31);
  make(21, 100);
  // 20 is the newest of all, so 19 falls out of the last 20 along with 21.
  assert.equal(pruneChanges(store, now), 2);
  assert.deepEqual([20, 18, 19, 21].map((n) => existsSync(join(store, id(n)))), [true, true, false, false]);
  rmSync(store, { recursive: true, force: true });
  for (let n = 0; n < 25; n++) make(n, 29);
  assert.equal(pruneChanges(store, now), 0, "young ones stay however many");
  rmSync(store, { recursive: true, force: true });
  for (let n = 0; n < 20; n++) make(n, 0);
  make(20, 2, 260 * 1024 * 1024);
  make(21, 3, 260 * 1024 * 1024);
  assert.equal(pruneChanges(store, now), 1, "above 500 MB the oldest goes first");
  assert.deepEqual([existsSync(join(store, id(20))), existsSync(join(store, id(21)))], [true, false]);
  rmSync(store, { recursive: true, force: true });
});

test("locateFolder: a folder through the same walls, with the right asked for", () => {
  const f = fixture({ "src/a.ts": "a" }, ["doc", "sua", "chay"]);
  const at = locateFolder(f.ctx, "w", "src", "chay");
  assert.deepEqual([at.real, at.segments, at.ws.name, at.root], [join(f.root, "src"), ["src"], "w", f.root]);
  assert.equal(locateFolder(f.ctx, "w", "", "chay").real, f.root);
  refused(() => locateFolder(f.ctx, "w", "src/a.ts", "chay"), "INVALID", /không phải thư mục/);
  refused(() => locateFolder(f.ctx, "w", "..", "chay"), "OUTSIDE_WORKSPACE");
  refused(() => locateFolder(f.ctx, "w", "khong-co", "doc"), "NOT_FOUND");
  refused(() => locateFolder(f.ctx, "w", "src", "mang"), "FORBIDDEN", /dùng mạng/);
  symlinkSync(f.outside, join(f.root, "ra"), "junction");
  refused(() => locateFolder(f.ctx, "w", "ra", "chay"), "OUTSIDE_WORKSPACE");
  f.ctx.workspaces.push({ name: "nha", path: f.home, rights: ["doc", "sua", "chay"], label: "noi_bo" }, { name: "ca", path: f.base, rights: ["doc", "chay"], label: "noi_bo" });
  refused(() => locateFolder(f.ctx, "nha", "data", "chay"), "FORBIDDEN", /thư mục cài AIO/);
  refused(() => locateFolder(f.ctx, "ca", "", "chay"), "FORBIDDEN", /thư mục cài AIO/, "a folder that holds AIO home");
  mkdirSync(join(f.root, "gwr-thu"));
  refused(() => locateFolder(f.ctx, "w", "gwr-thu", "chay"), "FORBIDDEN", /ERP/);
  assert.equal(locateFolder(f.ctx, "w", "gwr-thu", "doc").segments.join("/"), "gwr-thu");
});
