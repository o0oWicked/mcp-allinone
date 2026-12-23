import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { backup, checkBackup, lastGoodBackup, pruneBackups } from "../src/core/backup.ts";
import { ROUTES } from "../src/dashboard/api.ts";
import { openDb, sha256 } from "../src/core/db.ts";
import { T0 } from "./helpers.ts";

const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "aio-backup-"));
  temps.push(d);
  return d;
};
const open: DatabaseSync[] = [];
after(() => {
  for (const db of open) db.close();
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});
const connect = (path: string) => {
  const db = openDb(path);
  open.push(db);
  return db;
};
const addProject = (db: DatabaseSync, id: string) =>
  db.prepare("INSERT INTO project(id,name,name_fold,label,created_at,updated_at) VALUES(?,?,?,'noi_bo','t','t')").run(id, id, id);
const ids = (db: DatabaseSync) => (db.prepare("SELECT id FROM project ORDER BY id").all() as { id: string }[]).map((r) => r.id);

test("W21 5: CLI and dashboard save through linked backup directories", () => {
  const home = temp(), data = temp(), copies = temp();
  symlinkSync(data, join(home, "data"), "junction");
  symlinkSync(copies, join(data, "backups"), "junction");
  const cli = spawnSync(process.execPath, ["src/main.ts", "backup"], {
    windowsHide: true, encoding: "utf8", env: { ...process.env, AIO_HOME: home }, timeout: 20_000 });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).ok, true);
  const db = connect(join(data, "aio.db")), now = Date.now;
  const result = ROUTES["POST /api/backups"]!({ home, db, now,
    attach: { userHome: home, claude: null, backupDir: copies, now } }, new URLSearchParams(), {});
  assert.ok((result as { ok: boolean }).ok);
  assert.equal(readdirSync(copies).length, 2);
  assert.ok(lastGoodBackup(join(data, "backups"))?.newest);
});

test("a backup holds what a second connection wrote into the WAL, and restores", () => {
  const dir = temp();
  const live = join(dir, "aio.db");
  const reader = connect(live);
  const writer = connect(live);
  writer.exec("PRAGMA wal_autocheckpoint=0");
  addProject(writer, "p1");
  addProject(writer, "p2");
  assert.ok(statSync(`${live}-wal`).size > 0, "rows are still only in the WAL");

  const out = join(dir, "backups");
  const made = backup(reader, out, T0);
  assert.equal(made.path, join(out, "aio-20261223-100000.db"));
  assert.equal(made.bytes, statSync(made.path).size);
  assert.deepEqual(readdirSync(out), ["aio-20261223-100000.db"]);

  const before = sha256(readFileSync(made.path));
  const check = checkBackup(made.path);
  assert.deepEqual([check.ok, check.counts.project, check.counts.work, check.counts.event], [true, 2, 0, 0]);
  assert.equal(sha256(readFileSync(made.path)), before, "checking must not change the copy");
  assert.deepEqual(readdirSync(out), ["aio-20261223-100000.db"], "no sidecar files");

  const restored = join(temp(), "aio.db");
  copyFileSync(made.path, restored);
  const db = connect(restored);
  assert.deepEqual(ids(db), ["p1", "p2"]);
  addProject(db, "p3");
});

test("two backups in one second do not overwrite each other; Vietnam time crosses midnight", () => {
  const dir = temp();
  const db = connect(join(dir, "aio.db"));
  const first = backup(db, dir, T0);
  addProject(db, "p1");
  const second = backup(db, dir, T0);
  assert.equal(second.path, join(dir, "aio-20261223-100000-2.db"));
  assert.equal(checkBackup(first.path).counts.project, 0);
  assert.equal(checkBackup(second.path).counts.project, 1);
  assert.match(backup(db, dir, Date.parse("2026-12-23T17:30:05Z")).path, /aio-20261224-003005\.db$/);
});

test("a failed backup throws and leaves no half file", () => {
  const dir = temp();
  const db = connect(join(dir, "aio.db"));
  const out = join(dir, "backups");
  db.exec("BEGIN"); // VACUUM cannot run inside a transaction
  assert.throws(() => backup(db, out, T0), { code: "INVALID", message: /Không sao lưu được/ });
  db.exec("ROLLBACK");
  assert.deepEqual(readdirSync(out), []);
});

test("checkBackup says why a copy is not usable", () => {
  const dir = temp();
  const db = connect(join(dir, "aio.db"));
  for (let i = 0; i < 200; i++) addProject(db, `p${i}`);
  const good = backup(db, dir, T0).path;

  assert.equal(checkBackup(join(dir, "missing.db")).ok, false);
  const garbage = join(dir, "garbage.db");
  writeFileSync(garbage, "not a database at all".repeat(200));
  assert.equal(checkBackup(garbage).ok, false);
  const cut = join(dir, "cut.db");
  copyFileSync(good, cut);
  truncateSync(cut, Math.floor(statSync(good).size / 2));
  assert.equal(checkBackup(cut).ok, false);
  const other = join(dir, "other.db");
  const o = new DatabaseSync(other);
  o.exec("CREATE TABLE t(x)");
  o.close();
  assert.match(checkBackup(other).why, /phiên bản/);
  writeFileSync(join(dir, "empty.db"), "");
  assert.equal(checkBackup(join(dir, "empty.db")).ok, false);

  db.exec("PRAGMA foreign_keys=OFF");
  db.prepare("INSERT INTO project_source VALUES('s1','nobody','repo','x')").run();
  const broken = checkBackup(backup(db, dir, T0 + 1000).path);
  assert.equal(broken.ok, false);
  assert.match(broken.why, /foreign_key_check/);
});

const at = (day: number, n = "") => `aio-202612${String(day).padStart(2, "0")}-100000${n}.db`;
function backups(good: string[], bad: string[]): string {
  const dir = temp();
  const source = connect(join(temp(), "aio.db"));
  const made = backup(source, dir, T0).path;
  const content = readFileSync(made);
  rmSync(made);
  for (const name of good) writeFileSync(join(dir, name), content);
  for (const name of bad) writeFileSync(join(dir, name), "broken".repeat(100));
  return dir;
}

test("pruning keeps the newest N and deletes only our own names", () => {
  const dir = backups([at(1), at(2), at(3), at(3, "-2"), at(3, "-10")], []);
  const foreign = ["other.db", "aio-notes.txt", `${at(1)}.bak`, "aio-20261201-100000.db.tmp-abcd", "AIO-20261209-100000.DB", "xaio-20261201-100000.db"];
  for (const name of foreign) writeFileSync(join(dir, name), "keep me");
  mkdirSync(join(dir, "aio-20200101-000000.db"));
  const r = pruneBackups(dir, 2);
  assert.deepEqual(r.kept, [at(3, "-10"), at(3, "-2")]);
  assert.deepEqual(r.removed, [at(3), at(2), at(1)]);
  assert.deepEqual(readdirSync(dir).sort(), [...foreign, "aio-20200101-000000.db", ...r.kept].sort());
});

test("pruning always keeps the newest copy that passes the check", () => {
  const dir = backups([at(1), at(2)], [at(3), at(4)]);
  assert.deepEqual(pruneBackups(dir, 2), { kept: [at(4), at(3), at(2)], removed: [at(1)] });
  assert.deepEqual(pruneBackups(dir, 0), { kept: [at(2)], removed: [at(4), at(3)] });
  assert.deepEqual(readdirSync(dir), [at(2)]);
});

test("pruning deletes nothing when no copy passes, and tolerates a missing folder", () => {
  const dir = backups([], [at(1), at(2)]);
  assert.deepEqual(pruneBackups(dir, 0), { kept: [at(2), at(1)], removed: [] });
  assert.equal(readdirSync(dir).length, 2);
  assert.deepEqual(pruneBackups(join(dir, "nope"), 3), { kept: [], removed: [] });
  for (const keep of [-1, 1.5, NaN]) assert.throws(() => pruneBackups(dir, keep), { code: "INVALID" });
});

/** A real backup, then damaged by `sql`. */
function damaged(sql: string): string {
  const dir = temp();
  const db = connect(join(dir, "aio.db"));
  addProject(db, "p1");
  const path = backup(db, dir, T0).path;
  const x = new DatabaseSync(path);
  x.enableDefensive?.(false);
  x.exec(sql);
  x.close();
  return path;
}
const restorable = (path: string) => {
  const copy = join(temp(), "aio.db");
  copyFileSync(path, copy);
  openDb(copy).close();
};

test("a copy openDb could not use is not reported good", () => {
  const cases: [string, RegExp][] = [
    ["PRAGMA user_version=0", /phiên bản/],
    ["DROP TABLE op_log; PRAGMA user_version=0", /phiên bản/],
    ["PRAGMA user_version=99", /mới hơn/],
    ["DROP TABLE op_log", /op_log/],
    ["DROP TABLE session", /session/],
    ["DROP TABLE search_fts", /search_fts/],
    ["DROP TRIGGER event_no_delete", /event_no_delete/],
    ["ALTER TABLE note ADD COLUMN extra TEXT", /note/],
    ["DELETE FROM search_fts_data", /integrity_check|hỏng|Không đọc được/],
  ];
  for (const [sql, why] of cases) {
    const check = checkBackup(damaged(sql));
    assert.equal(check.ok, false, sql);
    assert.match(check.why, why, sql);
  }
  const good = damaged("CREATE TABLE later_extra(x)");
  assert.equal(checkBackup(good).ok, true, "extra objects do not stop openDb");
  restorable(good);
});

test("a copy that depends on a -wal file next to it is not reported good", () => {
  const dir = temp();
  const db = connect(join(dir, "aio.db"));
  db.exec("PRAGMA wal_autocheckpoint=0");
  addProject(db, "p1");
  const check = checkBackup(join(dir, "aio.db"));
  assert.equal(check.ok, false);
  assert.match(check.why, /-wal/);
});

test("pruning never trades a restorable copy for a newer one openDb cannot open", () => {
  const dir = backups([at(1)], []);
  copyFileSync(damaged("DROP TABLE op_log; PRAGMA user_version=0"), join(dir, at(2)));
  copyFileSync(damaged("PRAGMA user_version=99"), join(dir, at(3)));
  const r = pruneBackups(dir, 0);
  assert.deepEqual(r.kept, [at(1)]);
  restorable(join(dir, at(1)));
});
