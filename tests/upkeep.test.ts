import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { backup, checkBackup, lastGoodBackup } from "../src/core/backup.ts";
import { callSummary, logCall } from "../src/core/calls.ts";
import { openDb } from "../src/core/db.ts";
import { DAY, vnDay } from "../src/core/time.ts";
import { startUpkeep, upkeep } from "../src/core/upkeep.ts";
import { removeTestDir } from "./helpers.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "aio-upkeep-"));
  const path = join(root, "aio.db"), copies = join(root, "backups");
  const db = openDb(path);
  t.after(async () => { db.close(); await removeTestDir(root); });
  return { root, path, db, copies, list: () => readdirSync(copies).map(n => join(copies, n)) };
}

test("W24: chỉ dọn thư mục kiểm sao lưu hợp lệ cũ hơn một giờ", t => {
  const { db, root } = fixture(t);
  const now = Date.now() + 2 * 3600_000;
  const make = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "copy.db"), "test");
    return dir;
  };
  const old = make("aio-check-Ab12Cd");
  for (const suffix of ["journal", "wal", "shm"]) writeFileSync(join(old, "copy.db-" + suffix), "");
  const fresh = make("aio-check-123456");
  utimesSync(fresh, new Date(now), new Date(now));
  const extra = make("aio-check-abcdef");
  writeFileSync(join(extra, "keep"), "safe");
  const wrong = make("aio-check-abcdefg");
  const target = make("target");
  const link = join(root, "aio-check-ABC123");
  symlinkSync(target, link, "junction");
  const nested = make("aio-check-654321");
  symlinkSync(target, join(nested, "copy.db-wal"), "junction");

  upkeep(db, now, root);
  assert.ok(!existsSync(old));
  for (const dir of [fresh, extra, wrong, target, nested])
    assert.equal(readFileSync(join(dir, "copy.db"), "utf8"), "test");
  assert.equal(readFileSync(join(extra, "keep"), "utf8"), "safe");
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.ok(lstatSync(join(nested, "copy.db-wal")).isSymbolicLink());
});

test("W21 8: the first timer does not keep a short process alive", t => {
  const { root, path, copies } = fixture(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { openDb } from "./src/core/db.ts";
    import { startUpkeep } from "./src/core/upkeep.ts";
    startUpkeep(openDb(process.argv[1]), process.argv[2]);
  `, path, root], { windowsHide: true, timeout: 6000 });
  assert.equal(child.status, 0);
  assert.equal(existsSync(copies), false);
});

test("W21 4: remove only the failed copy and wait for the next hour", t => {
  const { root, db, copies, list } = fixture(t);
  const now = Date.now();
  const old = backup(db, copies, now - 2 * DAY);
  const bad = join(copies, "aio-20000101-000000.db");
  writeFileSync(bad, "broken");
  const errors = t.mock.method(console, "error", () => {});
  db.exec("PRAGMA user_version=99999");
  upkeep(db, now, root);
  assert.deepEqual(list().sort(), [bad, old.path].sort());
  assert.equal(errors.mock.calls[0]!.arguments[0], "AIO: Bản sao lưu mới không đạt kiểm tra.");
  upkeep(db, now + 3599_999, root);
  assert.equal(errors.mock.callCount(), 1);
  upkeep(db, now + 3600_000, root);
  assert.equal(errors.mock.callCount(), 2);
  assert.deepEqual(list().sort(), [bad, old.path].sort());
});

test("W21 5: linked data directory allows upkeep without following links inside calls", t => {
  const { root } = fixture(t);
  const dir = join(root, "linked"), target = join(root, "target");
  mkdirSync(join(target, "calls"), { recursive: true });
  symlinkSync(target, dir, "junction");
  const outside = join(root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(target, "calls", "2000-01-01.jsonl"), "junction");
  const db = openDb(join(dir, "aio.db"));
  try {
    upkeep(db, Date.now(), root);
    assert.ok(lastGoodBackup(join(target, "backups")));
    assert.ok(existsSync(join(target, "calls", "2000-01-01.jsonl")));
  } finally { db.close(); }
});

test("three processes start together, then recover an abandoned lock and a damaged newest copy", async t => {
  const { db, root, path, copies, list } = fixture(t);
  const script = `
    import { openDb } from "./src/core/db.ts";
    import { upkeep } from "./src/core/upkeep.ts";
    const db = openDb(process.argv[1]);
    process.stdout.write("ready");
    process.stdin.once("data", () => { upkeep(db, Date.now(), process.argv[2]); db.close(); });
  `;
  const children = Array.from({ length: 3 }, () => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", script, path, root], { windowsHide: true, timeout: 20_000 });
    const finished = once(p, "close");
    return { p, finished, ready: Promise.race([once(p.stdout, "data"), finished.then(() => assert.fail("early exit"))]) };
  });
  await Promise.all(children.map(c => c.ready));
  for (const { p } of children) p.stdin.end("go");
  for (const { finished } of children) assert.equal((await finished)[0], 0);
  assert.equal(list().length, 1);
  assert.ok(checkBackup(list()[0]!).ok);
  const stale = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const lock = new DatabaseSync(process.argv[1]);
    lock.exec("BEGIN IMMEDIATE");
    process.exit(0);
  `, join(root, "upkeep.lock")], { windowsHide: true });
  assert.equal(stale.status, 0);
  writeFileSync(list()[0]!, "broken");
  assert.equal(lastGoodBackup(copies), null);
  upkeep(db, Date.now(), root);
  assert.equal(list().length, 2);
  assert.ok(lastGoodBackup(copies)?.newest);
  assert.equal(list().filter(f => checkBackup(f).ok).length, 1);
});

test("periodic checks use verified copies and stop when the server closes", t => {
  const { root, db, list, copies } = fixture(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  startUpkeep(db, root)();
  t.mock.timers.tick(3000);
  assert.equal(existsSync(copies), false);
  const stop = startUpkeep(db, root);
  t.mock.timers.tick(2999);
  assert.equal(existsSync(copies), false);
  t.mock.timers.tick(1);
  assert.ok(checkBackup(list()[0]!).ok);
  const old = new Date(Date.now() - 2 * DAY);
  utimesSync(list()[0]!, old, old);
  t.mock.timers.tick(3600_000);
  assert.equal(list().length, 2);
  stop();
  for (const file of list()) utimesSync(file, old, old);
  t.mock.timers.tick(3600_000);
  assert.equal(list().length, 2);
});

test("new modification times cannot revive old backups, and a damaged newest copy is replaced", t => {
  const { root, db, copies, list } = fixture(t);
  const now = Date.now();
  backup(db, copies, now - 2 * DAY);
  upkeep(db, now, root);
  assert.equal(list().length, 2);
  const bad = backup(db, copies, now);
  writeFileSync(bad.path, "broken");
  assert.equal(lastGoodBackup(copies)?.newest, false);
  upkeep(db, now, root);
  assert.equal(list().length, 4);
  assert.equal(lastGoodBackup(copies)?.newest, true);
});

test("only finished jobs lose old outputs or temp, without following a junction", t => {
  const { root, db } = fixture(t);
  const old = new Date(Date.now() - 31 * DAY);
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "safe");
  const states = ["dang_chay", "mat_dau", "missing", "bad", "partial", "unknown", "xong", "loi", "da_huy"];
  const dir = (id: string) => join(root, "jobs", id);
  for (const state of states) {
    const folder = dir(state);
    mkdirSync(join(folder, "temp"), { recursive: true });
    writeFileSync(join(folder, "temp", "test"), "x");
    const out = join(folder, "output.txt");
    writeFileSync(out, "x");
    if (state !== "loi" && state !== "da_huy") utimesSync(out, old, old);
    const job = { id: state, state, kind: "lenh", workspace: "ws", path: ".", title: "test", label: "noi_bo",
      started_at: old.toISOString(), ended_at: state === "dang_chay" ? null : old.toISOString(),
      work_id: null, note: null, output: "", total_lines: 0, exit_code: null };
    if (state !== "missing") writeFileSync(join(folder, "job.json"), state === "bad" ? "{" :
      JSON.stringify({ pid: null, job: state === "partial" ? { id: state, state: "xong", ended_at: old.toISOString() } : job }));
  }
  symlinkSync(outside, join(dir("xong"), "temp", "link"), "junction");
  for (const id of ["loi", "da_huy"]) truncateSync(join(dir(id), "output.txt"), 151 * 1024 * 1024);
  const yesterday = new Date(Date.now() - DAY);
  utimesSync(join(dir("loi"), "output.txt"), yesterday, yesterday);
  upkeep(db, Date.now(), root);
  assert.equal(readFileSync(join(outside, "keep"), "utf8"), "safe");
  for (const id of states) {
    assert.equal(existsSync(join(dir(id), "job.json")), id !== "missing");
    assert.equal(existsSync(join(dir(id), "temp", "test")), !["xong", "loi", "da_huy"].includes(id));
    assert.equal(existsSync(join(dir(id), "output.txt")), !["xong", "loi"].includes(id));
  }
  assert.ok(!existsSync(join(dir("xong"), "temp")));
});

test("call summary counts 24 hours, keeps the last call and ignores partial lines", t => {
  const { root, path, db } = fixture(t);
  const entry = { client: "gemini", via: "http" as const, tool: "note_capture", ms: 2001, ok: true, bytes_in: 20, bytes_out: 10 };
  logCall(null, entry);
  logCall(path, entry);
  logCall(path, { ...entry, ms: 2000, ok: false, code: "INVALID" });
  logCall(path, { ...entry, client: "bad@x", tool: "bad.txt", code: "bad error" });
  const dir = join(root, "calls"), now = Date.now();
  const file = join(dir, vnDay(now) + ".jsonl");
  assert.doesNotMatch(readFileSync(file, "utf8"), /bad/);
  writeFileSync(file, "{", { flag: "a" });
  const old = join(dir, vnDay(now - 15 * DAY) + ".jsonl");
  writeFileSync(old, "{}");
  const row = callSummary(path, now).find(r => r.client === "gemini")!;
  assert.deepEqual([row.calls, row.errors, row.slow], [2, 1, 1]);
  const later = callSummary(path, now + 2 * DAY).find(r => r.client === "gemini")!;
  assert.deepEqual([later.last, later.calls], [row.last, 0]);
  upkeep(db, Date.now(), root);
  assert.ok(!existsSync(old) && existsSync(file));
});
