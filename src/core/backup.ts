// Consistent copies of the database, a check that a copy can be restored, and retention.
import { randomBytes } from "node:crypto";
import { closeSync, copyFileSync, type Dirent, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "./db.ts";
import { AioError } from "./errors.ts";
import { replaceFile } from "./replace.ts";
import { iso } from "./time.ts";

/** Our own names only: aio-YYYYMMDD-HHmmss[-n].db, Vietnam time. */
const NAME = /^aio-(\d{8}-\d{6})(?:-(\d+))?\.db$/;

const stamp = (now: number): string => iso(now + 7 * 3600_000).slice(0, 19).replace(/[-:]/g, "").replace("T", "-");

/** Cleanup that must not replace the real answer with its own failure. */
function discard(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  } catch { /* a locked leftover is harmless */ }
}

/** VACUUM INTO reads one consistent snapshot, including what is still only in the WAL. */
export function backup(db: DatabaseSync, dir: string, now: number): { path: string; bytes: number } {
  let tmp: string | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    let path = join(dir, `aio-${stamp(now)}.db`);
    for (let n = 2; existsSync(path); n++) path = join(dir, `aio-${stamp(now)}-${n}.db`);
    tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
    db.prepare("VACUUM INTO ?").run(tmp);
    const fd = openSync(tmp, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    replaceFile(tmp, path);
    return { path, bytes: statSync(path).size };
  } catch (e) {
    if (tmp) discard(tmp);
    throw new AioError("INVALID", `Không sao lưu được: ${(e as Error).message}. Kiểm tra dung lượng đĩa và quyền ghi vào thư mục sao lưu.`);
  }
}

const userVersion = (db: DatabaseSync): number => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

const schemaOf = (db: DatabaseSync): Map<string, string> =>
  new Map((db.prepare("SELECT type, name, sql FROM sqlite_schema").all() as { type: string; name: string; sql: string | null }[])
    .map((o) => [`${o.type} ${o.name}`, o.sql ?? ""]));

/** What this build expects, taken from openDb itself so there is no second list to forget. */
function expected(): { version: number; schema: Map<string, string>; tables: string[] } {
  const db = openDb(":memory:");
  try {
    const list = db.prepare("PRAGMA table_list").all() as { schema: string; name: string; type: string }[];
    const tables = list
      .filter((t) => t.schema === "main" && (t.type === "table" || t.type === "virtual") && !t.name.startsWith("sqlite_"))
      .map((t) => t.name);
    return { version: userVersion(db), schema: schemaOf(db), tables };
  } finally {
    db.close();
  }
}

const sizeOf = (path: string): number => (existsSync(path) ? statSync(path).size : 0);

/**
 * Proves a copy can be restored: its .db file alone, opened with openDb, gives the schema this build
 * expects. An older version passes when openDb can upgrade it, and `why` says so. Works on a private
 * temporary copy, so the backup is never changed. Never throws: a bad copy is an answer.
 */
export function checkBackup(path: string): { ok: boolean; why: string; counts: Record<string, number>; version: number | null } {
  const counts: Record<string, number> = {};
  let version: number | null = null;
  const fail = (why: string) => ({ ok: false, why, counts, version });
  let work: string | undefined;
  let db: DatabaseSync | undefined;
  try {
    for (const side of ["-wal", "-journal"])
      if (sizeOf(path + side) > 0) return fail(`Bên cạnh bản sao còn file ${side} có dữ liệu, riêng file .db không đủ để khôi phục.`);
    work = mkdtempSync(join(tmpdir(), "aio-check-"));
    const copy = join(work, "copy.db");
    copyFileSync(path, copy);

    db = new DatabaseSync(copy, { readOnly: true });
    version = userVersion(db);
    const integrity = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0]!.integrity_check !== "ok") return fail("Bản sao lưu bị hỏng (integrity_check).");
    db.close();
    db = undefined;

    const want = expected();
    if (version > want.version)
      return fail(`Bản sao ở phiên bản v${version}, mới hơn bản AIO đang chạy (v${want.version}). Mở bằng bản AIO mới hơn.`);
    if (version < 1) return fail("Bản sao không có phiên bản dữ liệu (v0): không phải bản sao lưu của AIO, hoặc đã hỏng.");

    db = openDb(copy); // the restore itself, upgrades included
    const have = schemaOf(db);
    const wrong = [...want.schema].filter(([name, sql]) => have.get(name) !== sql).map(([name]) => name);
    if (wrong.length) return fail(`Bản sao thiếu hoặc khác cấu trúc: ${wrong.slice(0, 5).join(", ")}.`);
    if (db.prepare("PRAGMA foreign_key_check").all().length) return fail("Bản sao lưu có liên kết dữ liệu bị đứt (foreign_key_check).");
    for (const table of want.tables) counts[table] = (db.prepare(`SELECT count(*) n FROM "${table}"`).get() as { n: number }).n;
    const why = version < want.version
      ? `Đạt, bản ở phiên bản cũ v${version}; khi khôi phục sẽ được nâng lên v${want.version}.`
      : "Đạt: mở được như khi khôi phục, không lỗi toàn vẹn, đủ cấu trúc.";
    return { ok: true, why, counts, version };
  } catch (e) {
    return fail(`Không đọc được bản sao lưu: ${(e as Error).message}.`);
  } finally {
    db?.close();
    if (work) discard(work);
  }
}

/**
 * Keeps the `keep` newest copies plus the newest one that passes checkBackup. When none passes,
 * deletes nothing: an old broken copy may still be the only thing left to recover from.
 */
export function pruneBackups(dir: string, keep: number): { removed: string[]; kept: string[] } {
  if (!Number.isInteger(keep) || keep < 0) throw new AioError("INVALID", "Số bản sao lưu cần giữ phải là số nguyên không âm.");
  let found: Dirent[];
  try {
    found = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { removed: [], kept: [] };
    throw new AioError("INVALID", `Không đọc được thư mục sao lưu ${dir}. Kiểm tra quyền.`);
  }
  const names = found
    .flatMap((e) => {
      const m = e.isFile() ? NAME.exec(e.name) : null;
      return m ? [{ name: e.name, at: m[1]!, n: Number(m[2] ?? 1) }] : [];
    })
    .sort((a, b) => b.at.localeCompare(a.at) || b.n - a.n)
    .map((x) => x.name);

  const good = names.find((name) => checkBackup(join(dir, name)).ok);
  if (!good) return { removed: [], kept: names };
  const kept = names.filter((name, i) => i < keep || name === good);
  const removed: string[] = [];
  for (const name of names.filter((n) => !kept.includes(n))) {
    try {
      rmSync(join(dir, name));
      removed.push(name);
    } catch {
      kept.push(name); // locked by another program: try again at the next prune
    }
  }
  return { removed, kept };
}
