import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { clientCeiling } from "../src/core/clients.ts";
import { fileChange } from "../src/adapters/write.ts";
import { loadWorkspaces, parseWorkspaces } from "../src/core/config.ts";
import { openDb, sha256 } from "../src/core/db.ts";
import { memoryRecord } from "../src/core/memory.ts";
import { projectSave } from "../src/core/project.ts";
import { recordPrompt } from "../src/core/prompts.ts";
import { workDecide, workOpen } from "../src/core/work.ts";
import { AioError } from "../src/core/errors.ts";
import { workspaceError, mapProblem } from "../src/dashboard/diagnostics.ts";
import { ROUTES, type Console } from "../src/dashboard/api.ts";

const root = mkdtempSync(join(tmpdir(), "aio-console-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
const code = (c: string, message?: RegExp) => (e: unknown) => e instanceof AioError && e.code === c && (!message || message.test(e.message));

let n = 0;
/** A temporary AIO home with three declared folders: a plain one, an ERP-like one and one holding the home. */
function setup(t: { after: (f: () => void) => void }) {
  const base = join(root, String(++n));
  const home = join(base, "nha", "aio"), plain = join(base, "DuAn"), erp = join(base, "Bravo-thu");
  for (const dir of [join(home, "config"), join(plain, "Mau"), erp, join(home, "tai-lieu")]) mkdirSync(dir, { recursive: true });
  const yaml = join(home, "config", "workspaces.yaml");
  writeFileSync(yaml, `# ghi chú đầu file
- ten: du-an
  duong_dan: '${plain}' # cạnh đường dẫn
  quyen: [doc]
  nhan: noi_bo
- ten: erp
  duong_dan: '${erp}'
  quyen: [doc]
  nhan: khach_hang
- ten: trong-aio
  duong_dan: '${join(home, "tai-lieu")}'
  quyen: [doc]
  nhan: noi_bo
- ten: tren-aio
  duong_dan: '${join(base, "nha")}'
  quyen: [doc]
  nhan: noi_bo
`);
  const db = openDb(":memory:");
  t.after(() => db.close());
  const app: Console = { home, db, now: () => Date.parse("2026-12-23T03:00:00Z"), attach: {} as never };
  const get = (route: string, query = "") => ROUTES[`GET ${route}`]!(app, new URLSearchParams(query), undefined) as any;
  const post = (route: string, body: unknown) => ROUTES[`POST ${route}`]!(app, new URLSearchParams(), body) as any;
  const folders = () => get("/api/folders");
  const entry = (name: string) => folders().entries.find((e: { ten: string }) => e.ten === name);
  const level = (name: string, level: string, confirm = false) =>
    post("/api/folders/level", { hash: folders().hash, index: entry(name).index, level, confirm });
  const text = () => readFileSync(yaml, "utf8");
  const events = () => (db.prepare("SELECT tool, object_id, action, detail FROM event ORDER BY id").all() as { tool: string; object_id: string; action: string; detail: string }[]);
  const hide = (name: string, an: string[]) => post("/api/folders/hidden", { hash: folders().hash, index: entry(name).index, an });
  const add = (ten: string, duong_dan: string, extra: object = {}) =>
    post("/api/folders", { hash: folders().hash, action: "them", ten, duong_dan, nhan: "noi_bo", ...extra });
  return { base, home, plain, erp, yaml, app, db, get, post, folders, entry, level, text, events, hide, add };
}

// ---------------------------------------------------------------- 1. rights

test("all four levels round-trip, legacy and custom lists stay untouched until chosen", (t) => {
  const s = setup(t);
  const original = s.text();
  assert.equal(s.entry("du-an").level, "xem");
  assert.equal(s.text(), original);
  writeFileSync(s.yaml, original.replace("[doc]", "[doc, chay]"));
  assert.equal(s.entry("du-an").level, "tuy_chinh");
  const all = ["doc", "sua", "chay", "mang"];
  for (const [level, length, confirm] of [["sua", 2, false], ["lenh", 3, true], ["tat_ca", 4, true], ["lenh", 3, false], ["xem", 1, false]] as const) {
    if (confirm) assert.throws(() => s.level("du-an", level), code("INVALID", /xác nhận/));
    s.level("du-an", level, confirm);
    const row = s.entry("du-an");
    assert.equal(row.level, level);
    assert.equal(row.chi_doc, level === "xem");
    assert.deepEqual(row.quyen, all.slice(0, length));
    assert.deepEqual(parseWorkspaces(s.text())[0]!.rights, row.quyen);
    assert.ok(s.text().includes("quyen: [" + row.quyen.join(", ") + "]"));
    assert.equal(s.text().includes("chi_doc:"), level === "xem");
  }
  assert.match(s.text(), /^# ghi chú đầu file\n/);
  assert.match(s.text(), /# cạnh đường dẫn/);
  assert.equal(s.events().length, 5);
  assert.deepEqual(JSON.parse(s.events().at(-1)!.detail), {
    truoc: { chi_doc: false, quyen: ["doc", "sua", "chay"] }, sau: { chi_doc: true, quyen: ["doc"] },
  });
});

test("network alone, removing read, unknown entries and a stale page are refused", (t) => {
  const s = setup(t);
  for (const level of ["mang", "doc", ""]) assert.throws(() => s.level("du-an", level, true), code("INVALID"));
  assert.throws(() => s.post("/api/folders/level", { hash: "cu", index: 0, level: "sua" }), code("STALE_REVISION"));
  assert.throws(() => s.post("/api/folders/level", { hash: s.folders().hash, index: 9, level: "sua" }), code("NOT_FOUND"));
});

test("ERP-like folders get nothing, AIO's own folder and what holds it get no commands", (t) => {
  const s = setup(t);
  const before = s.text();
  for (const value of ["sua", "lenh", "tat_ca"]) assert.throws(() => s.level("erp", value, true), code("FORBIDDEN", /ERP/));
  for (const name of ["trong-aio", "tren-aio"]) {
    assert.throws(() => s.level(name, "lenh", true), code("FORBIDDEN", /AIO/), name);
    assert.ok(s.entry(name).khoa.chay, name);
    assert.ok(s.entry(name).khoa.mang, name);
    assert.equal(s.entry(name).khoa.sua, null, name);
  }
  assert.equal(s.text(), before);
  assert.match(s.entry("erp").khoa.sua, /ERP/);
  assert.equal(s.entry("du-an").khoa.chay, null);
  s.level("trong-aio", "sua");
  assert.deepEqual(s.entry("trong-aio").quyen, ["doc", "sua"]);

  // A folder that holds an ERP folder, directly or one declared deeper.
  mkdirSync(join(s.plain, "gwr-test"));
  assert.throws(() => s.level("du-an", "lenh", true), code("FORBIDDEN", /ERP/));
});

test("a right written by hand where it is refused is shown and can be switched off", (t) => {
  const s = setup(t);
  writeFileSync(s.yaml, s.text().replace(/(tai-lieu'\n  quyen: )\[doc\]/, "$1[doc, sua, chay]"));
  assert.ok(s.entry("trong-aio").khoa.chay);
  s.level("trong-aio", "sua");
  assert.deepEqual(s.entry("trong-aio").quyen, ["doc", "sua"]);
});

test("moving an entry to another folder takes its rights back", (t) => {
  const s = setup(t);
  s.level("du-an", "lenh", true);
  const other = join(s.base, "Khac");
  mkdirSync(other);
  const same = s.post("/api/folders", { hash: s.folders().hash, action: "sua", index: 0, ten: "du-an", duong_dan: s.plain.toUpperCase(), nhan: "noi_bo" });
  assert.deepEqual(same.entries[0].quyen, ["doc", "sua", "chay"], "the same folder written differently keeps them");
  const moved = s.post("/api/folders", { hash: s.folders().hash, action: "sua", index: 0, ten: "du-an", duong_dan: other, nhan: "noi_bo" });
  assert.deepEqual(moved.entries[0].quyen, ["doc"]);
  assert.deepEqual(moved.da_tat, ["sua", "chay"]);
});

// ---------------------------------------------------------------- the read-only lock

test("a manual lock wins over handwritten rights, and cannot be raised to commands without confirmation", (t) => {
  const s = setup(t);
  writeFileSync(s.yaml, s.text().replace("quyen: [doc]", "quyen: [doc, sua, chay, mang]\n  chi_doc: true"));
  assert.equal(s.entry("du-an").level, "xem");
  assert.throws(() => s.level("du-an", "lenh"), code("INVALID", /xác nhận/));
  s.level("du-an", "sua");
  assert.deepEqual(s.entry("du-an").quyen, ["doc", "sua"]);
  assert.doesNotMatch(s.text(), /chi_doc/);
});

test("an ERP folder is locked whatever the file says and cannot be unlocked", (t) => {
  const s = setup(t);
  writeFileSync(s.yaml, s.text().replace("quyen: [doc]\n  nhan: khach_hang", "quyen: [doc, sua]\n  chi_doc: false\n  nhan: khach_hang"));
  assert.match(s.entry("erp").erp, /ERP/);
  assert.equal(s.entry("du-an").erp, null);
  const before = s.text();
  assert.throws(() => s.level("erp", "tat_ca", true), code("FORBIDDEN", /ERP/));
  assert.throws(() => s.level("erp", "xem"), code("FORBIDDEN", /ERP/));
  assert.equal(s.text(), before);
  assert.deepEqual(s.events(), []);
});

test("a new folder is locked when asked, and always when it looks like ERP", (t) => {
  const s = setup(t);
  const [a, b, c] = ["Tham", "Gwr-mau", "Thuong"].map((n) => join(s.base, n));
  for (const dir of [a, b, c]) mkdirSync(dir!);
  s.add("tham-khao", a!, { level: "xem" });
  assert.throws(() => s.add("thuong", c!, { level: "tat_ca" }), code("INVALID", /xác nhận/));
  assert.throws(() => s.add("erp-2", b!, { nhan: "khach_hang", level: "sua" }), code("FORBIDDEN", /ERP/));
  assert.throws(() => s.add("aio", s.home, { level: "tat_ca", confirm: true }), code("FORBIDDEN", /AIO/));
  s.add("mau-erp", b!, { nhan: "khach_hang" });
  s.add("thuong", c!, { level: "tat_ca", confirm: true });
  assert.deepEqual(["tham-khao", "mau-erp", "thuong"].map((n) => [s.entry(n).chi_doc, s.entry(n).quyen]),
    [[true, ["doc"]], [true, ["doc"]], [false, ["doc", "sua", "chay", "mang"]]]);
  assert.equal(s.text().match(/chi_doc/g)!.length, 2);

  assert.match(s.get("/api/folders/check", `path=${encodeURIComponent(`"${b}"`)}`).erp, /ERP/);
  for (const path of [c!, "\\\\may\\chia-se\\gwr-demo", "gwr-demo", ""])
    assert.equal(s.get("/api/folders/check", `path=${encodeURIComponent(path)}`).erp, null, path);
});

test("editing an entry keeps the lock, the hidden names and the rest", (t) => {
  const s = setup(t);
  writeFileSync(s.yaml, s.text().replace("quyen: [doc]\n  nhan: noi_bo", "quyen: [doc]\n  chi_doc: true\n  an: [runtime] # giấu\n  chua: Mã nguồn\n  nhan: noi_bo"));
  const other = join(s.base, "Khac");
  mkdirSync(other);
  s.post("/api/folders", { hash: s.folders().hash, action: "sua", index: 0, ten: "doi-ten", duong_dan: other, nhan: "khach_hang" });
  assert.match(s.text(), /chi_doc: true\n  an: \[runtime\] # giấu\n  chua: Mã nguồn/);
});

// ---------------------------------------------------------------- hidden names

test("hidden names are saved one per entry, checked like any other change", (t) => {
  const s = setup(t);
  s.hide("du-an", ["runtime", "  khach/*/ket-noi ", "", "runtime"]);
  assert.deepEqual(s.entry("du-an").an, ["runtime", "khach/*/ket-noi"]);
  assert.match(s.text(), /an: \[runtime, khach\/\*\/ket-noi\]/);
  const before = s.text();
  for (const bad of ["..\\ra", "C:\\x", "/goc", "a|b"]) assert.throws(() => s.hide("du-an", [bad]), code("INVALID"), bad);
  assert.equal(s.text(), before);
  s.hide("du-an", []);
  assert.doesNotMatch(s.text(), /\ban:/);
  assert.deepEqual(s.events().map((e) => [e.action, e.object_id]), [["doi_phan_giau", "du-an"], ["doi_phan_giau", "du-an"]]);
  assert.deepEqual(JSON.parse(s.events()[1]!.detail), { truoc: { an: ["runtime", "khach/*/ket-noi"] }, sau: { an: [] } });
});

// ---------------------------------------------------------------- one record for every change

test("every change of what AI may do is written down, and a refused one is not", (t) => {
  const s = setup(t);
  const dir = join(s.base, "Moi");
  mkdirSync(dir);
  s.add("moi", dir);
  s.post("/api/folders", { hash: s.folders().hash, action: "sua", index: s.entry("moi").index, ten: "moi-2", duong_dan: dir, nhan: "noi_bo" });
  s.level("moi-2", "sua");
  s.post("/api/folders", { hash: s.folders().hash, action: "bo", index: s.entry("moi-2").index });
  s.post("/api/ceiling", { hash: s.get("/api/ceiling").apps[0].hash, client: "chatgpt", value: "khach_hang", confirm: true });
  const events = s.events();
  assert.deepEqual(events.map((e) => [e.tool, e.action, e.object_id]), [["settings", "thu_muc_them", "moi"], ["settings", "thu_muc_sua", "moi-2"],
    ["settings", "doi_muc", "moi-2"], ["settings", "thu_muc_bo", "moi-2"], ["settings", "chatgpt_muc", "chatgpt"]]);
  const [added, renamed, right, removed, ceiling] = events.map((e) => JSON.parse(e.detail));
  assert.deepEqual(added, { truoc: null, sau: { ten: "moi", duong_dan: dir, nhan: "noi_bo", quyen: ["doc"], chi_doc: true } });
  assert.deepEqual([renamed.truoc.ten, renamed.sau.ten], ["moi", "moi-2"]);
  assert.deepEqual(right, { truoc: { quyen: ["doc"], chi_doc: true }, sau: { quyen: ["doc", "sua"], chi_doc: false } });
  assert.deepEqual([removed.truoc.quyen, removed.sau], [["doc", "sua"], null]);
  assert.deepEqual(ceiling, { truoc: { muc: "noi_bo" }, sau: { muc: "khach_hang" } });

  assert.throws(() => s.add("x", join(s.base, "khong-co")), code("INVALID"));
  assert.throws(() => s.post("/api/folders/level", { hash: "cu", index: 0, level: "xem" }), code("STALE_REVISION"));
  assert.throws(() => s.level("du-an", "tat_ca"), code("INVALID"));
  assert.equal(s.events().length, 5);
});

// ---------------------------------------------------------------- the map

test("the map is shown with plain words, missing places and named commands", (t) => {
  const s = setup(t);
  assert.equal(s.entry("du-an").ban_do, null);
  assert.equal(s.entry("du-an").loi_ban_do, null);
  writeFileSync(join(s.home, "config", "ban-do.yaml"), `du-an:
  chua: Mã nguồn
  dung_khi: Khi sửa mã
  chi_nguoi_dung: [node duyet.mjs]
  lenh: {kiem: npm test}
  ngan:
    Mau: {vai_tro: mau, sua: khong, chua: Mẫu biên bản, loi_di: Chép ra ngoài rồi sửa}
    ra: {vai_tro: ket_qua, sua: nhan, chua: Bản giao, dung_khi: Khi giao, xong_chay: [kiem]}
`);
  const e = s.entry("du-an");
  assert.deepEqual([e.chua, e.dung_khi], ["Mã nguồn", "Khi sửa mã"]);
  assert.deepEqual(e.ban_do.the.map((c: any) => [c.path, c.vai_tro, c.sua, c.co]), [["Mau", "mẫu", "không sửa", "ok"], ["ra", "kết quả", "chỉ nhận bản chuyển tới", "missing"]]);
  assert.equal(e.ban_do.the[0].loi_di, "Chép ra ngoài rồi sửa");
  assert.deepEqual([e.ban_do.lenh, e.ban_do.chi_nguoi_dung], [{ kiem: "npm test" }, ["node duyet.mjs"]]);

  writeFileSync(join(s.home, "config", "ban-do.yaml"), "du-an:\n  ngan:\n    Mau: {vai_tro: khac}\n");
  assert.equal(s.entry("du-an").ban_do, null);
  assert.match(s.entry("du-an").loi_ban_do, /vai_tro/);
  assert.ok(s.folders().mapHash);
});

test("full access skips AIO and ERP, saves once, and a bad selection changes nothing", (t) => {
  const s = setup(t);
  const extra = join(s.base, "Extra");
  mkdirSync(extra);
  s.add("extra", extra, { level: "sua" });
  const backup = join(s.home, "data", "settings-backup");
  const before = s.text(), count = readdirSync(backup).length;
  const full = (indices: number[], confirm = true, hash = sha256(before)) =>
    s.post("/api/folders/full", { hash, indices, confirm });
  assert.throws(() => full([0, 4], false), code("INVALID", /xác nhận/));
  assert.throws(() => full([0, 99]), code("NOT_FOUND"));
  assert.equal(s.text(), before);
  assert.equal(s.events().length, 1);
  assert.equal(readdirSync(backup).length, count);
  s.db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON event WHEN NEW.object_id='extra'
    BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END`);
  assert.throws(() => full([0, 4]), /ledger unavailable/);
  assert.equal(s.text(), before);
  assert.equal(s.events().length, 1);
  s.db.exec("DROP TRIGGER reject_second");
  const done = full([0, 1, 2, 3, 4, 4]);
  assert.deepEqual(done.entries.map((e: any) => e.level), ["tat_ca", "xem", "xem", "xem", "tat_ca"]);
  assert.equal(readdirSync(backup).length, count + 1);
  assert.deepEqual(s.events().slice(1).map((e) => e.object_id), ["du-an", "extra"]);
  assert.throws(() => full([0]), code("STALE_REVISION"));
  s.level("du-an", "xem");
  rmSync(extra, { recursive: true });
  const broken = s.text();
  assert.throws(() => full([0, 4], true, sha256(broken)), code("INVALID"));
  assert.equal(s.text(), broken);
});

test("the picker shows only directories and suggests a unique name and customer label", (t) => {
  const s = setup(t);
  writeFileSync(join(s.plain, "khong-hien.txt"), "khong-doc");
  const check = (path: string) => s.get("/api/folders/check", new URLSearchParams({ path }).toString());
  const result = s.get("/api/folders/browse", new URLSearchParams({ path: s.plain }).toString());
  assert.deepEqual(result.folders, ["Mau"]);
  assert.doesNotMatch(JSON.stringify(result), /khong-hien|khong-doc/);
  assert.throws(() => s.get("/api/folders/browse", "path=.."), code("FORBIDDEN"));
  const child = join(s.erp, "Dự-Án");
  mkdirSync(child);
  assert.equal(check(child).customer, true);
  assert.equal(check(child).name, "Dự-Án 2");
  assert.ok(check(s.home).khoa.chay);
});

test("a newly marked customer area cannot be elevated under a lower label", (t) => {
  const s = setup(t);
  const ctx = { ...s.app, workspaces: [], client: { name: "codex-cli", sessionId: null, maxLabel: "khach_hang" as const } };
  projectSave(ctx, { name: "Hợp đồng", label: "khach_hang", sources: [{ kind: "folder", path: join(s.plain, "Mau") }] });
  const old = s.text();
  assert.match(s.entry("du-an").khoa.sua, /Khách hàng/);
  assert.throws(() => s.level("du-an", "sua"), code("FORBIDDEN", /Khách hàng/));
  assert.throws(() => s.post("/api/folders/full", { hash: sha256(old), indices: [0], confirm: true }), code("FORBIDDEN"));
  assert.equal(s.text(), old);
});

test("a card edit preserves all other bytes, validates the candidate and checks both revisions", (t) => {
  const s = setup(t);
  const path = join(s.home, "config", "ban-do.yaml");
  const original = `# giữ thứ tự
Dự-Án:
  ngan:
    Mau: { vai_tro: mau, sua: khong, chua: Biểu mẫu } # giữ lại
    ra:
      vai_tro: ket_qua
      sua: nhan # bản giao
      chua: Kết quả
`;
  writeFileSync(path, original);
  const input = () => ({ hash: s.folders().hash, mapHash: s.folders().mapHash, index: 0, path: "Mau", mode: "them" });
  const edit = (body: object) => s.post("/api/folders/mode", body);
  const old = input();
  assert.throws(() => edit(old), code("FORBIDDEN"));
  s.level("du-an", "sua");
  assert.throws(() => edit(old), code("STALE_REVISION"));
  const first = input();
  assert.throws(() => edit({ ...first, mode: "sai" }), code("INVALID"));
  assert.throws(() => edit({ ...first, path: "khac" }), code("INVALID"));
  const after = edit(first);
  assert.equal(after.entries[0].ban_do.the[0].mode, "them");
  assert.equal(readFileSync(path, "utf8"), original.replace("sua: khong", "sua: them"));
  const backup = join(s.home, "data", "settings-backup");
  const kept = readdirSync(backup).find((name) => name.startsWith("ban-do-"));
  assert.equal(readFileSync(join(backup, kept!), "utf8"), original);
  assert.deepEqual(JSON.parse(s.events().at(-1)!.detail), { truoc: { path: "Mau", sua: "khong" }, sau: { path: "Mau", sua: "them" } });
  assert.throws(() => edit(first), code("STALE_REVISION"));
  for (const mode of ["lenh", "nhan", "thang", "khong"]) assert.equal(edit({ ...input(), mode }).entries[0].ban_do.the[0].mode, mode);
  const bad = original.replace("vai_tro: ket_qua", "vai_tro: sai");
  writeFileSync(path, bad);
  assert.throws(() => edit(input()), code("INVALID"));
  assert.equal(readFileSync(path, "utf8"), bad);
});

test("today shows the latest eight open works without deadlines and flags pending review", (t) => {
  const s = setup(t);
  const ctx = { ...s.app, workspaces: [], client: { name: "codex-cli", sessionId: null, maxLabel: "khach_hang" as const } };
  const project = projectSave(ctx, { name: "Giấy tờ" }).project;
  for (let i = 1; i <= 10; i++) workOpen(ctx, { title: "Việc " + i, goal: "In", project_id: project.id, next_step: "Chọn giấy" });
  memoryRecord(ctx, { kind: "su_that", body: "Khổ giấy A5" });
  const d = s.get("/api/today");
  assert.equal(d.needsReview, true);
  assert.equal(d.active.length, 8);
  assert.deepEqual({ ...d.active[0] }, { title: "Việc 10", project: "Giấy tờ", next_step: "Chọn giấy", updated_at: new Date(ctx.now()).toISOString() });
  assert.equal(d.active.at(-1).title, "Việc 3");
});

test("event summaries describe files and keep unknown codes and JSON in details", (t) => {
  const s = setup(t);
  const add = s.db.prepare("INSERT INTO event(at,client,tool,object_id,action,detail) VALUES(?,?,?,?,?,?)");
  const detail = JSON.stringify({ change_id: "chg_123", files: [{ action: "tao", path: "Mau/ghi-chu.md", workspace: "tai-lieu" }] });
  for (const action of ["ghi", "chua_co_cau"]) add.run(new Date().toISOString(), "claude-code", "file_change", "chg_123", action, detail);
  const { events } = s.get("/api/events");
  assert.equal(events[1].sentence, "Claude Code tạo file ghi-chu.md trong tai-lieu.");
  for (const e of events) {
    assert.match(e.sentence, /Claude Code/);
    assert.doesNotMatch(e.sentence, /chg_|change_id|files|workspace|chua_co_cau|[{}]/);
    assert.equal(e.detail, detail);
  }
});

// ---------------------------------------------------------------- decisions

test("decisions are listed with their place, proof and replacement, and confirmed only the review way", (t) => {
  const s = setup(t);
  const db = openDb(join(s.home, "data", "aio.db"));
  t.after(() => db.close());
  s.app.db = db;
  let at = Date.parse("2026-12-20T03:00:00Z");
  s.app.now = () => at;
  const ai = { db, now: () => (at += 60_000), workspaces: [], client: { name: "codex-cli", maxLabel: "khach_hang" as const, sessionId: "q1" } };
  const project = projectSave(ai, { name: "Truyện" }).project;
  const work = workOpen(ai, { title: "Xuất PDF", goal: "In được", project_id: project.id }).work;
  const old = workDecide(ai, { work_id: work.id, body: "Khổ A5", reason: "Nhà in quen" }).decision;
  recordPrompt(ai, { session_id: "q1", text: "Đổi sang khổ B5 nhé." });
  const now = workDecide(ai, { work_id: work.id, body: "Khổ B5", quote: "Đổi sang khổ B5 nhé.", replaces: [old.id] }).decision;
  const loose = memoryRecord(ai, { kind: "quyet_dinh", body: "Luôn để lề 15mm", scope_project: project.id }).memory;
  memoryRecord(ai, { kind: "su_that", body: "không phải quyết định" });

  const { items, projects } = s.get("/api/decisions");
  assert.deepEqual(items.map((d: any) => d.id), [loose.id, now.id, old.id], "newest first");
  assert.deepEqual(projects, [{ id: project.id, name: "Truyện" }]);
  const [c, b, a] = items;
  assert.deepEqual([b.work, b.work_id, b.project_id, b.said_by, b.quote, b.replaced_by], ["Xuất PDF", work.id, project.id, "anh", "Đổi sang khổ B5 nhé.", null]);
  assert.deepEqual([a.status, a.reason, a.replaced_by.id, a.replaced_by.body], ["bi_thay", "Nhà in quen", now.id, "Khổ B5"]);
  assert.deepEqual([c.work_id, c.project_id, c.status, c.said_by, c.confirmable], [null, project.id, "ung_vien", "ai", true]);
  assert.deepEqual([a.confirmable, b.confirmable], [false, false]);

  s.post("/api/memory/decide", { id: c.id, expected_revision: c.revision, action: "xac_nhan" });
  const after = s.get("/api/decisions").items.find((d: any) => d.id === c.id);
  assert.deepEqual([after.status, after.said_by, after.confirmable], ["hieu_luc", "anh", false]);

  // In use on the AI's word alone: the user can vouch for it here, once.
  const alone = workDecide(ai, { work_id: work.id, body: "In hai mặt" }).decision;
  const row = () => s.get("/api/decisions").items.find((d: any) => d.id === alone.id);
  assert.deepEqual([row().status, row().said_by, row().confirmable], ["hieu_luc", "ai", true]);
  s.post("/api/memory/decide", { id: alone.id, expected_revision: row().revision, action: "xac_nhan" });
  assert.deepEqual([row().said_by, row().confirmable], ["anh", false]);
  assert.throws(() => s.post("/api/memory/decide", { id: alone.id, expected_revision: row().revision, action: "xac_nhan" }), code("BAD_TRANSITION"));
});

// ---------------------------------------------------------------- 3. jobs and changes

function job(home: string, id: string, o: object, output?: string) {
  const dir = join(home, "data", "jobs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify({ pid: null, job: {
    id, kind: "lenh", workspace: "du-an", path: "", label: "noi_bo", title: "npm test", state: "xong", exit_code: 0,
    started_at: "2026-12-23T02:00:00.000Z", ended_at: "2026-12-23T02:01:00.000Z", work_id: null, note: null, ...o,
  } }));
  if (output !== undefined) writeFileSync(join(dir, "output.txt"), output);
}

test("jobs are listed newest first with the end of their output, without colours or secrets", async (t) => {
  const s = setup(t);
  assert.deepEqual((await s.get("/api/jobs")).jobs, []);
  job(s.home, "j1", { started_at: "2026-12-23T01:00:00.000Z", state: "loi", exit_code: 1 }, "a\n");
  job(s.home, "j2", {}, `${Array.from({ length: 5000 }, (_, i) => `dòng ${i}`).join("\n")}\n\u001b[31mđỏ\u001b[0m\u001b]0;tiêu đề\u0007\npassword: Abc12345\n<img src=x onerror=alert(1)>\n`);
  mkdirSync(join(s.home, "data", "jobs", "hong"), { recursive: true });
  writeFileSync(join(s.home, "data", "jobs", "hong", "job.json"), "{");
  const r = await s.get("/api/jobs");
  assert.deepEqual(r.jobs.map((j: { id: string }) => j.id), ["j2", "j1"]);
  assert.equal(r.unreadable, 1);
  const [j2] = r.jobs;
  assert.doesNotMatch(j2.output, /\u001b|Abc12345|dòng 100\n/);
  assert.match(j2.output, /dòng 4999\nđỏ\n/);
  assert.match(j2.output, /<img src=x/, "text stays text; the page never reads it as HTML");
  assert.ok(j2.output.split("\n").length <= 40);
  assert.equal(r.jobs[1].exit_code, 1);
});

test("stopping a job goes through the jobs module, and says so while it is missing", async (t) => {
  const s = setup(t);
  job(s.home, "j1", { state: "dang_chay", ended_at: null, exit_code: null });
  await assert.rejects(async () => s.post("/api/jobs/cancel", { job_id: "../x" }), code("INVALID"));
  await assert.rejects(async () => s.post("/api/jobs/cancel", { job_id: "khong-co" }), code("NOT_FOUND"));

  s.app.load = async () => null;
  await assert.rejects(async () => s.post("/api/jobs/cancel", { job_id: "j1" }), code("INVALID", /chưa có phần/));
  assert.equal((await s.get("/api/jobs")).jobs[0].state, "dang_chay");

  const asked: string[] = [];
  s.app.load = async () => ({
    jobCancel: async (_: unknown, i: { job_id: string }) => { asked.push(i.job_id); return { state: "da_huy" }; },
    // A runner that died is reported by the module, not by the stored file.
    jobGet: async () => ({ state: "mat_dau" }),
  });
  assert.equal((await s.post("/api/jobs/cancel", { job_id: "j1" })).state, "da_huy");
  assert.deepEqual(asked, ["j1"]);
  assert.equal((await s.get("/api/jobs")).jobs[0].state, "mat_dau");
  assert.equal(s.events().at(-1)!.action, "viec_nen_dung");
});

test("the stop button reaches the real jobs module", async (t) => {
  const s = setup(t);
  mkdirSync(join(s.home, "data"), { recursive: true });
  const db = openDb(join(s.home, "data", "aio.db"));
  t.after(() => db.close());
  s.app.db = db;
  s.app.now = Date.now;
  const id = "job_0123456789", dir = join(s.home, "data", "jobs", id);
  job(s.home, id, { state: "dang_chay", ended_at: null, exit_code: null }, "đang chạy\n");
  writeFileSync(join(dir, "live"), String(Date.now()));

  // Stands in for the runner, which ends the job once it sees the cancel file. Nothing is executed.
  const runner = setInterval(() => {
    if (!existsSync(join(dir, "cancel"))) return;
    clearInterval(runner);
    job(s.home, id, { state: "da_huy", exit_code: null });
  }, 20);
  t.after(() => clearInterval(runner));
  assert.equal((await s.post("/api/jobs/cancel", { job_id: id })).state, "da_huy");
  assert.ok(existsSync(join(dir, "cancel")));

  // A runner that is gone: the module reports it, whatever the file still says.
  job(s.home, id, { state: "dang_chay", ended_at: null, exit_code: null });
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "live"), old, old);
  assert.equal((await s.get("/api/jobs")).jobs[0].state, "mat_dau");
});

// ---------------------------------------------------------------- 4. ChatGPT

test("the ceiling of ChatGPT is raised only after the question", (t) => {
  const s = setup(t);
  assert.equal(s.get("/api/ceiling").apps[0].value, "noi_bo");
  assert.throws(() => s.post("/api/ceiling", { hash: s.get("/api/ceiling").apps[0].hash, client: "chatgpt", value: "khach_hang" }), code("INVALID", /xác nhận/));
  assert.throws(() => s.post("/api/ceiling", { hash: s.get("/api/ceiling").apps[0].hash, client: "chatgpt", value: "cong_khai" }), code("INVALID"));
  assert.equal(s.post("/api/ceiling", { hash: s.get("/api/ceiling").apps[0].hash, client: "chatgpt", value: "khach_hang", confirm: true }).apps[0].value, "khach_hang");
  assert.throws(() => s.post("/api/ceiling", { hash: "cu", client: "chatgpt", value: "noi_bo" }), code("STALE_REVISION"));
  assert.equal(clientCeiling(s.home, "chatgpt"), "khach_hang");
  assert.equal(clientCeiling(s.home, "gemini"), "noi_bo", "each app has its own level");
  assert.equal(s.post("/api/ceiling", { hash: s.get("/api/ceiling").apps[0].hash, client: "chatgpt", value: "noi_bo" }).apps[0].value, "noi_bo");
  assert.deepEqual(s.events().map((e) => e.action), ["chatgpt_muc", "chatgpt_muc"]);
});

test("the page writes only text into the document", () => {
  const app = readFileSync(resolve(import.meta.dirname, "../src/dashboard/page/app.js"), "utf8");
  assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
});

test("files the AI changed are listed for 30 days and can be put back", async (t) => {
  const s = setup(t);
  mkdirSync(join(s.home, "data"), { recursive: true });
  const db = openDb(join(s.home, "data", "aio.db"));
  t.after(() => db.close());
  s.app.db = db;
  s.app.now = Date.now;
  assert.deepEqual((await s.get("/api/changes")).changes, []);
  s.level("du-an", "sua");
  const ctx = { db, now: Date.now, workspaces: loadWorkspaces(s.yaml), client: { name: "chatgpt", sessionId: null, maxLabel: "noi_bo" as const } };
  writeFileSync(join(s.plain, "cu.txt"), "cũ\n");
  const made = fileChange(ctx, { changes: [{ workspace: "du-an", path: "moi.txt", action: "tao", text: "xin chào\n" }] });
  fileChange(ctx, { changes: [{ workspace: "du-an", path: "cu.txt", action: "thay", expected_hash: sha256("cũ\n"), text: "mới\n" }] });

  const { changes } = await s.get("/api/changes");
  assert.equal(changes.length, 2);
  const first = changes.find((c: { id: string }) => c.id === made.change_id);
  assert.deepEqual(first.files, [{ workspace: "du-an", path: "moi.txt", what: "tạo" }]);
  assert.deepEqual([first.client, first.tool, first.complete], ["chatgpt", "file_change", true]);
  assert.doesNotMatch(JSON.stringify(changes), /xin chào/, "the list names files, never their content");

  const undone = await s.post("/api/changes/undo", { change_id: made.change_id });
  assert.match(undone.readback, /đã về như trước/);
  assert.equal(existsSync(join(s.plain, "moi.txt")), false);
  await assert.rejects(async () => s.post("/api/changes/undo", { change_id: made.change_id }), code("INVALID", /đã được hoàn tác/));
  await assert.rejects(async () => s.post("/api/changes/undo", { change_id: "../x" }), code("INVALID"));
  s.app.load = async () => null;
  await assert.rejects(async () => s.post("/api/changes/undo", { change_id: made.change_id }), code("INVALID", /chưa có phần/));
  assert.equal((await s.get("/api/changes")).changes.length, 3, "the list itself needs no module");

  s.app.now = () => Date.now() + 31 * 86_400_000;
  assert.deepEqual((await s.get("/api/changes")).changes, []);
});

test("W17.1 names the folder or actual row and explains loader failures", t => {
  const s = setup(t);
  const ok = {ten: "DuAn", duong_dan: s.plain, quyen: ["doc"], nhan: "noi_bo"};
  for (const [patch, reason] of [
    [{ten: "dựán"}, /trùng/], [{nhan: undefined}, /thiếu nhãn/],
    [{nhan: "sai"}, /nhãn.*Công khai/], [{quyen: ["sua"]}, /quyền đọc/],
    [{quyen: ["doc","mang"]}, /chạy lệnh/], [{quyen: ["abc"]}, /quyền.*đọc/],
    [{duong_dan: join(s.base,"gone")}, /không tìm thấy.*gone/i],
    [{duong_dan: s.plain.slice(0,3)}, /gốc ổ đĩa/], [{an: [".."]}, /giấu/],
    [{chi_doc: 1}, /chỉ đọc/], [{ngan: [{}]}, /ngăn.*1.*đường dẫn/i],
  ] as const) {
    const item = {...ok, ten: "Hai", ...patch};
    writeFileSync(s.yaml, JSON.stringify([ok,item]));
    const d = s.folders();
    assert.ok(d.loi.includes(item.ten), d.loi);
    assert.match(d.loi, reason);
  }
  writeFileSync(s.yaml, JSON.stringify([ok,{...ok, ten: ""}]));
  const d = s.folders();
  for (const msg of [d.loi,d.entries[1].loi]) assert.match(msg, /mục số 2.*tên/i);
  writeFileSync(s.yaml, JSON.stringify([ok,{...ok, ten:"Con",duong_dan:join(s.plain,"Mau"),nhan:"khach_hang"}]));
  assert.match(s.entry("DuAn").canh_bao, /DuAn.*Con.*Khách hàng/);
});

test("W17.1 YAML details and map errors reach the page", t => {
  const s = setup(t);
  const map = join(s.home,"config","ban-do.yaml");
  writeFileSync(map, "du-an:\n  ngan: [}\n");
  let e = s.entry("du-an");
  assert.match(e.loi_ban_do, /du-an.*cú pháp/);
  assert.match(e.chi_tiet_ban_do, /ban-do.yaml.*dòng 2/);
  writeFileSync(map, "du-an: {ngan: {Mau: {vai_tro: mau, sua: sai, chua: abc}}}");
  e = s.entry("du-an");
  assert.match(e.loi_ban_do, /du-an.*Mau.*cách sửa/);
  writeFileSync(s.yaml, "- ten: Một\n  quyen: [}\n");
  assert.match(s.folders().chi_tiet, /workspaces.yaml.*dòng 2/);
});

test("W17.2 system roots and descendants rejected during inspection and save", t => {
  const s = setup(t);
  const check = (path: string) => s.get("/api/folders/check", new URLSearchParams({path}).toString());
  const sibling = s.plain + "-other";
  mkdirSync(sibling);
  for (const key of ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) {
    const previous = process.env[key];
    try {
      process.env[key] = s.plain.toUpperCase() + "\\";
      for (const path of [s.plain, join(s.plain,"Mau")]) {
        assert.match(check(path).invalid, /hệ thống/);
        assert.throws(() => s.add("X",path,{level:"tat_ca",confirm:true}), /hệ thống/);
      }
      assert.equal(check(sibling).invalid,null);
      process.env[key] = "";
      assert.equal(check(s.plain).invalid,null);
      delete process.env[key];
      assert.equal(check(s.plain).invalid,null);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
});

test("W17.1 unknown loader errors keep the original text and identify the folder", () => {
  const raw = 'workspaces.yaml, mục "Hồ sơ": quy tắc mới. Sửa file rồi chạy lại.';
  const err = workspaceError(raw);
  assert.match(err.message, /Hồ sơ/);
  assert.equal(err.detail.chi_tiet, raw);
  const map = mapProblem("Hồ sơ", "quy tắc mới");
  assert.match(map.message, /Hồ sơ/);
  assert.equal(map.detail.chi_tiet, "quy tắc mới");
});

test("W17.1 an unreadable map does not hide the folder list", t => {
  const s = setup(t);
  mkdirSync(join(s.home,"config","ban-do.yaml"));
  const e = s.entry("du-an");
  assert.match(e.loi_ban_do, /du-an.*không đọc được/);
  assert.match(e.chi_tiet_ban_do, /EISDIR|EPERM|EACCES/);
});
