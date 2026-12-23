import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { documentCreate } from "../src/adapters/docgen.ts";
import { fileRead, locateFolder, locateTarget, workspaceInspect } from "../src/adapters/files.ts";
import { gitChanges } from "../src/adapters/history.ts";
import { fileChange, fileUndo } from "../src/adapters/write.ts";
import { cardAt, loadSetup, namedCommand, offLimits, pathway, requireNotReserved } from "../src/core/cards.ts";
import { sha256 } from "../src/core/db.ts";
import { jobsRoot, output, type Job } from "../src/core/jobs.ts";
import { makeCtx, PHONE } from "./helpers.ts";

const MAP = `
giay:
  chua: Giấy tờ
  skill: [van-ban]
  ngan:
    Nguon: { vai_tro: nguon, sua: them, chua: Số liệu }
    Mau: { vai_tro: mau, sua: khong, chua: Mẫu }
    DangLam: { vai_tro: dang_lam, sua: thang, chua: Nháp }
    BanGiao: { vai_tro: ket_qua, sua: nhan, chua: Đã chốt, loi_di: Làm bản kế tiếp ở DangLam }
    LuuTru: { vai_tro: luu_tru, sua: nhan, chua: Bản cũ }
ma:
  chua: Phần mềm
  chi_nguoi_dung: [comic chapter approve]
  lenh: { thu: node --test }
  ngan:
    src: { vai_tro: ma_nguon, sua: thang, chua: Mã, xong_chay: [thu] }
    src/khuon: { vai_tro: may_sinh, sua: lenh, chua: Máy sinh }
    docs: { vai_tro: nguon, sua: khong, chua: Thiết kế }
`;

function fixture(t: TestContext, o: { map?: string; extra?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), "aio-cards-"));
  const put = (path: string, text: string) => {
    const full = join(home, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    return sha256(Buffer.from(text));
  };
  for (const d of ["giay", "ma", "thamkhao", "BravoGia"]) mkdirSync(join(home, d));
  const at = (d: string) => `'${join(home, d)}'`;
  put("config/workspaces.yaml", `
- { ten: giay, duong_dan: ${at("giay")}, quyen: [doc, sua], nhan: noi_bo }
- { ten: ma, duong_dan: ${at("ma")}, quyen: [doc, sua, chay], nhan: noi_bo, an: ["ops/config"] }
- { ten: tham khao, duong_dan: ${at("thamkhao")}, quyen: [doc, sua, chay], nhan: noi_bo, chi_doc: true, an: [runtime, "khach/*/ket-noi", "*connection*"] }
- { ten: erp, duong_dan: ${at("BravoGia")}, quyen: [doc, sua, chay, mang], nhan: khach_hang }
${o.extra ?? ""}`);
  put("config/ban-do.yaml", o.map ?? MAP);
  const setup = loadSetup(home);
  const ctx = makeCtx({ path: join(home, "data", "aio.db"), workspaces: setup.workspaces });
  t.after(() => { ctx.db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10 }); });
  return { home, ctx, put, notes: setup.notes, ws: (name: string) => ctx.workspaces.find(w => w.name === name)! };
}
const change = (ctx: ReturnType<typeof makeCtx>, c: object) => fileChange(ctx, { changes: [c as never] });
const refused = (pattern: RegExp) => (e: { code?: string; message: string }) => e.code === "FORBIDDEN" && pattern.test(e.message);

test("W16.1 hidden missing suffix behind an internal junction creates nothing", t => {
  const { home, ctx, ws } = fixture(t);
  mkdirSync(join(home, "ma/ops"));
  symlinkSync(join(home, "ma/ops"), join(home, "ma/tat"), "junction");
  assert.throws(() => change(ctx, { workspace: "ma", action: "tao", path: "tat/config/a.txt", text: "x" }), { code: "SECRET_FILE" });
  assert.equal(existsSync(join(home, "ma/ops/config")), false);
  assert.equal(existsSync(join(home, "data/changes")), false);
  assert.throws(() => locateTarget(ctx, ws("ma"), "tat/config/a.txt"), { code: "SECRET_FILE" });
});

test("W16.2 undo respects the current card and restores user content for them and nhan", t => {
  const { home, ctx, put, ws } = fixture(t);
  const card = cardAt(ws("ma"), ["src"])!;
  for (const mode of ["them", "nhan", "khong", "lenh"] as const) {
    card.sua = "thang";
    const path = "src/" + mode + ".txt";
    const expected_hash = put("ma/" + path, "cũ");
    const { change_id } = change(ctx, { workspace: "ma", path, action: "thay", expected_hash, text: "mới" });
    card.sua = mode;
    const undo = () => fileUndo(ctx, { change_id });
    const denied = mode === "khong" || mode === "lenh";
    if (denied) assert.throws(undo, refused(mode === "lenh" ? /chỉ đổi bằng lệnh/ : /không cho sửa/));
    else undo();
    assert.equal(readFileSync(join(home, "ma", path), "utf8"), denied ? "mới" : "cũ");
  }
});

test("W16.3 folded workspace keys close only the ambiguous map", t => {
  const { ctx, ws } = fixture(t, { map: MAP + "\n' MÁ ': {}" });
  assert.match(ws("ma").mapError ?? "", /trùng|hai lần/);
  assert.equal(ws("ma").map, undefined);
  assert.throws(() => change(ctx, { workspace: "ma", path: "a.txt", action: "tao", text: "x" }), refused(/bản đồ/i));
  assert.ok(ws("giay").map);
});

test("W16.4 a card reserves its parent directory for creation and move targets", t => {
  const { ctx, put } = fixture(t, { map: MAP.replace("src/khuon", "contracts/v1") });
  const expected_hash = put("ma/a.txt", "x");
  for (const c of [{ action: "tao", path: "CONTRACTS", text: "x" }, { action: "chuyen", path: "a.txt", to: "contracts", expected_hash }])
    assert.throws(() => change(ctx, { workspace: "ma", ...c }), refused(/thư mục.*contracts\/v1/i));
  change(ctx, { workspace: "ma", path: "contract", action: "tao", text: "x" });
});

test("W16.5 inspect reports actual rights for uncarded paths and broken maps", t => {
  const { ctx, ws, put } = fixture(t);
  put("ma/a.txt", "x");
  const inspect = () => workspaceInspect(ctx, { workspace: "ma", path: "a.txt" }).card ?? "";
  assert.match(inspect(), /quyền thư mục.*đọc, sửa, chạy lệnh/);
  ws("ma").rights = ["doc"];
  assert.match(inspect(), /chỉ đọc/);
  const broken = fixture(t, { map: "ma: []" });
  broken.put("ma/a.txt", "x");
  assert.match(workspaceInspect(broken.ctx, { workspace: "ma", path: "a.txt" }).card ?? "", /hỏng.*chỉ đọc/);
  assert.deepEqual(workspaceInspect(broken.ctx, {}).workspaces!.find(w => w.name === "ma")!.rights, ["doc"]);
});

test("W16.6 filtered skill shows its own modes without a general or unrelated draft", t => {
  const { ctx, ws } = fixture(t);
  const ma = ws("ma");
  for (const c of ma.map!.the) c.skill = [c.sua === "thang" ? "code" : "view"];
  cardAt(ma, ["docs"])!.vai_tro = "ma_nguon";
  const way = JSON.stringify(pathway(ctx, ma, "view"));
  assert.doesNotMatch(way, /Cả thư mục|DangLam|sửa thẳng/);
  assert.match(way, /docs.*không sửa/);
  assert.match(way, /khuon.*chỉ đổi bằng lệnh/);
  assert.doesNotMatch(JSON.stringify(pathway(ctx, ma, "other")), /Cả thư mục|DangLam/);
  assert.match(JSON.stringify(pathway(ctx, ma)), /sửa thẳng/);
});

test("W16.7 failures identify the requested member and line range", t => {
  const { ctx, put } = fixture(t);
  put("ma/a.txt", "x");
  const file = { workspace: "ma", path: "a.txt" };
  const bad = { ...file, member: "b.txt", from_line: 4, to_line: 2 };
  const [error] = fileRead(ctx, { files: [file, bad] }).errors!;
  assert.deepEqual(error, { ...bad, code: error!.code, message: error!.message });
});

test("W16.7 outside junction gives the same reason whether the target exists or not", t => {
  const { home, ctx, put } = fixture(t);
  put("ma/a.txt", "x");
  symlinkSync(join(home, "giay"), join(home, "ma/out"), "junction");
  const read = () => fileRead(ctx, { files: [{ workspace: "ma", path: "a.txt" }, { workspace: "ma", path: "out/b.txt" }] }).errors![0]!;
  const missing = read();
  assert.equal(missing.code, "OUTSIDE_WORKSPACE");
  put("giay/b.txt", "x");
  assert.deepEqual(read(), missing);
});

test("W16.8 only workers violate command-only cards in job output", t => {
  const { ctx } = fixture(t);
  const dir = join(jobsRoot(ctx), "test");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "output.txt"), "");
  const job: Job = { id: "test", kind: "lenh", workspace: "ma", path: "src", label: "noi_bo", title: "test",
    state: "xong", exit_code: 0, started_at: "", ended_at: null, output: "", total_lines: 0, work_id: null, note: null,
    changed_files: ["khuon/a.json", "b.ts"] };
  assert.equal(output(ctx, job, {}).trai_the, undefined);
  assert.deepEqual(output(ctx, { ...job, kind: "tho" }, {}).trai_the, ["khuon/a.json"]);
});

test("the lock beats the rights in the file, and an ERP folder is locked whatever the file says", t => {
  const { ctx, put, ws } = fixture(t);
  put("thamkhao/a.md", "cũ");
  for (const name of ["tham khao", "erp"]) {
    assert.equal(ws(name).locked, true);
    assert.deepEqual(ws(name).rights, ["doc"]);
    assert.throws(() => change(ctx, { workspace: name, path: "x.md", action: "tao", text: "x" }), refused(/khóa chỉ đọc.*giay:DangLam/));
    assert.throws(() => documentCreate(ctx, { workspace: name, path: "x.docx", content: { kind: "word", markdown: "x" } }), refused(/khóa chỉ đọc/));
    assert.throws(() => locateFolder(ctx, name, "", "chay"), refused(/khóa chỉ đọc/));
  }
  assert.equal(fileRead(ctx, { files: [{ workspace: "tham khao", path: "a.md" }] }).files[0]!.text, "cũ");
});

test("hidden names stay out of listing, search, read and git, at any depth and by pattern", t => {
  const { home, ctx, put } = fixture(t);
  const inside = ["runtime/log.md", "khach/a/ket-noi/db.md", "khach/a/hoso.md", "khach/a/ket-noi-cu.md", "sql-connections.md", "x/Runtime/y.md"];
  for (const p of inside) put(`thamkhao/${p}`, "mốc-tìm");
  const repo = join(home, "thamkhao");
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test", ...a], { stdio: "pipe" });
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "đầu tiên");
  const seen = ["khach/a/hoso.md", "khach/a/ket-noi-cu.md"];
  const found = workspaceInspect(ctx, { workspace: "tham khao", query: "mốc-tìm" });
  assert.deepEqual(found.matches!.map(m => m.path).sort(), seen);
  assert.ok(found.omitted_count >= 3);
  assert.deepEqual(workspaceInspect(ctx, { workspace: "tham khao", glob: "**/*.md" }).entries!.map(e => e.path).sort(), seen);
  assert.throws(() => fileRead(ctx, { files: [{ workspace: "tham khao", path: "RUNTIME/log.md" }] }), { code: "SECRET_FILE" });
  assert.throws(() => gitChanges(ctx, { workspace: "tham khao", path: "runtime" }), { code: "SECRET_FILE" });
  const { commits } = gitChanges(ctx, { workspace: "tham khao" });
  const shown = gitChanges(ctx, { workspace: "tham khao", commit: commits![0]!.commit });
  assert.deepEqual(shown.files!.map(f => f.path).sort(), seen);
  assert.equal(shown.omitted_count, 4);
  assert.doesNotMatch(shown.text!, /runtime|connections|ket-noi\//i);
});

test("the nearest card decides, and a refusal says what to do instead", t => {
  const { ctx, put, ws } = fixture(t);
  assert.equal(cardAt(ws("ma"), ["SRC", "Khuon", "a.json"])!.path, "src/khuon");
  assert.equal(cardAt(ws("ma"), ["srcx", "a"]), null);
  change(ctx, { workspace: "ma", path: "src/a.ts", action: "tao", text: "x" });
  assert.throws(() => change(ctx, { workspace: "ma", path: "src/khuon/a.json", action: "tao", text: "x" }), refused(/chỉ đổi bằng lệnh.*thu/));
  assert.throws(() => change(ctx, { workspace: "ma", path: "docs/a.md", action: "tao", text: "x" }), refused(/không sửa/));
  // A place the map does not name follows the rights of the folder, undo included.
  const free = change(ctx, { workspace: "ma", path: "moi/a.ts", action: "tao", text: "x" });
  change(ctx, { workspace: "ma", path: "moi/a.ts", action: "thay", expected_hash: free.files[0]!.hash!, text: "y" });
  fileUndo(ctx, { change_id: change(ctx, { workspace: "ma", path: "b.ts", action: "tao", text: "x" }).change_id });

  const old = put("giay/Nguon/so.md", "1");
  change(ctx, { workspace: "giay", path: "Nguon/moi.md", action: "tao", text: "2" });
  for (const c of [{ action: "thay", expected_hash: old, text: "3" }, { action: "xoa", expected_hash: old }, { action: "chuyen", expected_hash: old, to: "DangLam/so.md" }])
    assert.throws(() => change(ctx, { workspace: "giay", path: "Nguon/so.md", ...c }), refused(/chỉ thêm file mới/));
});

test("a draft is delivered by moving it, then only replaced by a newer one, and undo still works", t => {
  const { ctx, home } = fixture(t);
  const hash = change(ctx, { workspace: "giay", path: "DangLam/a_v01.md", action: "tao", text: "bản một" }).files[0]!.hash!;
  assert.throws(() => change(ctx, { workspace: "giay", path: "BanGiao/b.md", action: "tao", text: "x" }), refused(/Làm bản kế tiếp ở DangLam/));
  const moved = change(ctx, { workspace: "giay", path: "DangLam/a_v01.md", action: "chuyen", expected_hash: hash, to: "BanGiao/a_v01.md" });
  const from = { workspace: "giay", path: "BanGiao/a_v01.md", expected_hash: hash };
  assert.throws(() => change(ctx, { ...from, action: "xoa" }), refused(/chỉ nhận/));
  assert.throws(() => change(ctx, { ...from, action: "chuyen", to: "DangLam/a.md" }), refused(/chỉ nhận/));
  const archived = change(ctx, { ...from, action: "chuyen", to: "LuuTru/a_v01.md" });
  fileUndo(ctx, { change_id: archived.change_id });
  fileUndo(ctx, { change_id: moved.change_id });
  assert.equal(readFileSync(join(home, "giay/DangLam/a_v01.md"), "utf8"), "bản một");
});

test("a broken map closes writing for its folder only, and a broken folder list closes everything without throwing", t => {
  const one = fixture(t, { map: MAP.replace("sua: thang, chua: Mã,", "sua: tuy_y, chua: Mã,") });
  assert.match(one.notes.join(), /"ma" đang hỏng/);
  one.put("ma/src/a.ts", "x");
  assert.equal(fileRead(one.ctx, { files: [{ workspace: "ma", path: "src/a.ts" }] }).files.length, 1);
  assert.throws(() => change(one.ctx, { workspace: "ma", path: "src/b.ts", action: "tao", text: "x" }), refused(/Bản đồ/));
  assert.throws(() => locateFolder(one.ctx, "ma", "", "chay"), refused(/Bản đồ/));
  change(one.ctx, { workspace: "giay", path: "DangLam/a.md", action: "tao", text: "x" });
  assert.equal(fixture(t, { map: "a: [" }).notes.length, 4);
  for (const bad of ["../ngoai", "C:/x"]) assert.match(fixture(t, { map: `ma: { ngan: { '${bad}': { vai_tro: tam, sua: khong, chua: x } } }` }).notes.join(), /an toàn/);
  const all = fixture(t, { extra: "- { ten: giay }" });
  assert.deepEqual(all.ctx.workspaces, []);
  assert.match(all.notes.join(), /sổ việc vẫn dùng được/);
});

test("named commands, steps kept for the user, and files changed where nobody edits", t => {
  const { ws } = fixture(t);
  assert.deepEqual(namedCommand(ws("ma"), "thu"), ["node", "--test"]);
  assert.throws(() => namedCommand(ws("ma"), "constructor"), { code: "NOT_FOUND" });
  for (const argv of [["comic", "chapter", "approve", "c1"], ["cmd", "/c", "comic --json chapter approve c1"],
    [".venv\\Scripts\\python.exe", "-m", "comic_studio.interfaces.cli.main", "chapter", "approve"]])
    assert.throws(() => requireNotReserved(ws("ma"), argv), refused(/bước duyệt/));
  requireNotReserved(ws("ma"), ["comic", "chapter", "list"]);
  assert.deepEqual(offLimits(ws("ma"), [], ["src/a.ts", "docs/a.md", "src/khuon/a.json", "b.txt"]), ["docs/a.md"]);
  assert.deepEqual(offLimits(ws("ma"), ["docs"], ["a.md"]), ["docs/a.md"].map(() => "a.md"));
});

test("the way through a folder points at another folder when this one is locked", t => {
  const { ctx, ws } = fixture(t);
  assert.match(JSON.stringify(pathway(ctx, ws("tham khao"))), /giay:DangLam/);
  const way = JSON.stringify(pathway(ctx, ws("giay"), "van-ban"));
  for (const word of ["DangLam", "BanGiao", "Mau", "skill_get"]) assert.ok(way.includes(word), word);
  // A client that may not see the drafts folder is not told about it.
  ws("giay").label = "khach_hang";
  assert.doesNotMatch(JSON.stringify(pathway({ ...ctx, client: PHONE }, ws("tham khao"))), /giay/);
});

test("git changes: commits, one commit, a range, uncommitted text, masks and bad input", t => {
  const { home, ctx, put } = fixture(t);
  const git = (...a: string[]) => execFileSync("git", ["-C", join(home, "ma"), "-c", "user.name=t", "-c", "user.email=t@example.test", ...a], { stdio: "pipe", encoding: "utf8" });
  assert.throws(() => gitChanges(ctx, { workspace: "ma" }), { code: "NOT_FOUND" });
  git("init", "-q");
  assert.deepEqual(gitChanges(ctx, { workspace: "ma" }).commits, []);
  put("ma/src/a.ts", "một\n"); git("add", "-A"); git("commit", "-qm", "DEMO-1 thêm a");
  put("ma/src/a.ts", "hai\npassword = 'MatKhauThat9'\n"); put("ma/tài liệu.md", "x\n"); git("add", "-A"); git("commit", "-qm", "DEMO-2 sửa a");
  put("ma/src/a.ts", "ba\n");
  const before = git("rev-parse", "HEAD") + git("status", "--porcelain");
  const list = gitChanges(ctx, { workspace: "ma", path: "src/a.ts" });
  assert.deepEqual(list.commits!.map(c => c.subject), ["DEMO-2 sửa a", "DEMO-1 thêm a"]);
  assert.equal(list.uncommitted, 1);
  assert.equal(gitChanges(ctx, { workspace: "ma", query: "demo-1" }).commits!.length, 1);
  const [second, first] = list.commits!.map(c => c.commit);
  const one = gitChanges(ctx, { workspace: "ma", commit: second! });
  assert.deepEqual(one.files!.map(f => [f.path, f.status, f.added, f.removed]), [["src/a.ts", "sửa", 2, 1], ["tài liệu.md", "thêm", 1, 0]]);
  assert.match(one.text!, /\+hai/);
  assert.doesNotMatch(one.text!, /MatKhauThat9/);
  assert.match(gitChanges(ctx, { workspace: "ma", commit: first! }).text!, /\+một/);
  assert.equal(gitChanges(ctx, { workspace: "ma", from: first!, commit: second! }).files!.length, 2);
  assert.match(gitChanges(ctx, { workspace: "ma", commit: "dang_sua" }).text!, /\+ba/);
  assert.throws(() => gitChanges(ctx, { workspace: "ma", commit: "--output=x" }), { code: "INVALID" });
  assert.throws(() => gitChanges(ctx, { workspace: "ma", commit: "deadbeef" }), { code: "NOT_FOUND" });
  assert.throws(() => gitChanges(ctx, { workspace: "ma", path: "../giay" }), { code: "OUTSIDE_WORKSPACE" });
  assert.equal(git("rev-parse", "HEAD") + git("status", "--porcelain"), before);
});

test("a locked folder reached through a parent or child entry stays locked, hidden and labelled", t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "aio-fence-")));
  for (const d of ["config", "cha/khoa/runtime", "cha/khoa/trong", "cha/khac"]) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, "cha/khoa/runtime/a.md"), "kín");
  writeFileSync(join(home, "config/workspaces.yaml"), `
- { ten: cha, duong_dan: '${join(home, "cha")}', quyen: [doc, sua, chay], nhan: noi_bo }
- { ten: khoa, duong_dan: '${join(home, "cha/khoa")}', quyen: [doc], nhan: khach_hang, chi_doc: true, an: [runtime] }
- { ten: trong, duong_dan: '${join(home, "cha/khoa/trong")}', quyen: [doc, sua, chay], nhan: noi_bo }`);
  const ctx = makeCtx({ path: join(home, "aio", "data", "aio.db"), workspaces: loadSetup(home).workspaces });
  t.after(() => { ctx.db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  assert.deepEqual(ctx.workspaces.map(w => w.label), ["khach_hang", "khach_hang", "khach_hang"]);
  const way = pathway(ctx, ctx.workspaces[2]!);
  assert.doesNotMatch(JSON.stringify(way), /Cả thư mục/);
  assert.match(way.quyen, /chỉ đọc/);
  assert.match(workspaceInspect(ctx, { workspace: "cha", path: "khoa/trong" }).card ?? "", /chỉ đọc/);
  for (const [workspace, path] of [["cha", "khoa/a.md"], ["cha", "KHOA/trong/a.md"], ["trong", "a.md"]])
    assert.throws(() => change(ctx, { workspace, path, action: "tao", text: "x" }), refused(/"khoa" đang khóa/));
  assert.throws(() => locateFolder(ctx, "cha", "", "chay"), refused(/"khoa" đang khóa/));
  locateFolder(ctx, "cha", "khac", "chay");
  assert.throws(() => fileRead(ctx, { files: [{ workspace: "cha", path: "khoa/runtime/a.md" }] }), { code: "SECRET_FILE" });
  assert.equal(workspaceInspect(ctx, { workspace: "cha", query: "kín" }).matches!.length, 0);
  change(ctx, { workspace: "cha", path: "khac/a.md", action: "tao", text: "x" });
});

test("a repository whose config points its files elsewhere shows only what is here", t => {
  const { home, ctx, put } = fixture(t);
  const git = (...a: string[]) => execFileSync("git", ["-C", join(home, "ma"), "-c", "user.name=t", "-c", "user.email=t@example.test", ...a], { stdio: "pipe" });
  put("ma/a.md", "ở đây\n"); put("ngoai/a.md", "BÍ MẬT NGOÀI\n");
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "một");
  git("config", "core.worktree", join(home, "ngoai"));
  const shown = gitChanges(ctx, { workspace: "ma", commit: "dang_sua" });
  assert.deepEqual(shown.files, []);
  assert.doesNotMatch(JSON.stringify(shown), /BÍ MẬT/);
});
