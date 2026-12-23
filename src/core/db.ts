import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AioError } from "./errors.ts";
import { canSee, maxLabel } from "./label.ts";
import { fold } from "./text.ts";
import { iso } from "./time.ts";
import type { Ctx, Label } from "./types.ts";

const MIGRATIONS: string[] = [`
CREATE TABLE project(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, name_fold TEXT NOT NULL UNIQUE, aliases TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'hoat_dong', goal TEXT, review_every_days INTEGER,
  label TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
CREATE TABLE project_source(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id), kind TEXT NOT NULL,
  path TEXT NOT NULL, UNIQUE(project_id, path)) STRICT;
CREATE TABLE work(
  id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL, risk TEXT NOT NULL,
  packs TEXT NOT NULL, project_id TEXT REFERENCES project(id), holder TEXT, next_step TEXT, waiting_for TEXT,
  due_at TEXT, review_at TEXT, label TEXT NOT NULL, req_version INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT) STRICT;
CREATE INDEX work_status ON work(status);
CREATE TABLE criterion(
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES work(id), text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'chua_kiem', evidence TEXT, req_version INTEGER NOT NULL) STRICT;
CREATE TABLE checkpoint(
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES work(id), body TEXT NOT NULL, unsure TEXT,
  client TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;
CREATE TABLE source(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT NOT NULL, hash TEXT, observed_at TEXT NOT NULL,
  UNIQUE(kind, ref, hash)) STRICT;
CREATE TABLE memory(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL, reason TEXT, condition TEXT,
  scope_pack TEXT, scope_project TEXT REFERENCES project(id), scope_work TEXT REFERENCES work(id),
  said_by TEXT NOT NULL, quote TEXT, prompt_id TEXT, status TEXT NOT NULL, label TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, verified_at TEXT) STRICT;
CREATE TABLE memory_dep(
  memory_id TEXT NOT NULL REFERENCES memory(id), kind TEXT NOT NULL CHECK(kind IN ('thay_cho','dua_vao','xung_dot')),
  target_memory TEXT REFERENCES memory(id), target_source TEXT REFERENCES source(id)) STRICT;
CREATE TABLE note(
  id TEXT PRIMARY KEY, raw TEXT NOT NULL, client TEXT NOT NULL, work_id TEXT REFERENCES work(id),
  project_id TEXT REFERENCES project(id), status TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;
CREATE TABLE reminder(
  id TEXT PRIMARY KEY, work_id TEXT REFERENCES work(id), note_id TEXT REFERENCES note(id), text TEXT NOT NULL,
  remind_at TEXT NOT NULL, app TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;
CREATE TABLE session(
  id TEXT PRIMARY KEY, client TEXT NOT NULL, work_id TEXT REFERENCES work(id), cwd TEXT,
  started_at TEXT NOT NULL, last_seen TEXT NOT NULL) STRICT;
CREATE TABLE prompt_log(
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, work_id TEXT, text TEXT NOT NULL,
  at TEXT NOT NULL, expires_at TEXT NOT NULL) STRICT;
CREATE TABLE event(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, client TEXT NOT NULL, session_id TEXT,
  tool TEXT NOT NULL, object_id TEXT, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}') STRICT;
CREATE INDEX event_object ON event(object_id, id);
CREATE TRIGGER event_no_update BEFORE UPDATE ON event BEGIN SELECT RAISE(ABORT, 'event is append-only'); END;
CREATE TRIGGER event_no_delete BEFORE DELETE ON event BEGIN SELECT RAISE(ABORT, 'event is append-only'); END;
CREATE TABLE op_log(
  client TEXT NOT NULL, op_id TEXT NOT NULL, tool TEXT NOT NULL, request_hash TEXT NOT NULL,
  result TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(client, op_id)) STRICT;
CREATE VIRTUAL TABLE search_fts USING fts5(kind UNINDEXED, ref UNINDEXED, body, tokenize='unicode61');
`];

/** `lockWaitMs`: how long one statement waits for another process to finish writing. */
export function openDb(path: string, lockWaitMs = 5000): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: lockWaitMs });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;");
  const version = () => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  // Every hook call opens the ledger, so do not take the write lock unless there is something to migrate.
  if (version() !== MIGRATIONS.length) tx(db, () => {
    const v = version();
    if (v > MIGRATIONS.length) throw new Error(`Database is newer (v${v}) than this build (v${MIGRATIONS.length}).`);
    for (let i = v; i < MIGRATIONS.length; i++) db.exec(MIGRATIONS[i]!);
    db.exec(`PRAGMA user_version=${MIGRATIONS.length}`);
  });
  return db;
}

/** IMMEDIATE so two client processes cannot both read, then both write. Not re-entrant. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export const newId = (prefix: string): string => `${prefix}_${randomBytes(5).toString("hex")}`;
export const sha256 = (s: string | Uint8Array): string => createHash("sha256").update(s).digest("hex");

const stable = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(stable)
  : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, stable(x)]))
    : v;

// Reclassification of a project raises the label of its memories. Propagate it through
// provenance links on read, including replays that would otherwise bypass the writer.
export const inheritedMemoryLabels = `WITH RECURSIVE inherited(id,label) AS (
    SELECT d.memory_id,t.label FROM memory_dep d JOIN memory t ON t.id=d.target_memory
    UNION SELECT d.memory_id,i.label FROM memory_dep d JOIN inherited i ON i.id=d.target_memory
  )`;

export function basisLabel(ctx: Ctx, ids: readonly string[]): Label {
  if (!ids.length) return "cong_khai";
  const rows = ctx.db.prepare(`${inheritedMemoryLabels}
    SELECT m.id,m.label,i.label AS inherited FROM memory m LEFT JOIN inherited i ON i.id=m.id
    WHERE m.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
  if (new Set(rows.map(r => r.id)).size !== new Set(ids).size) {
    throw new AioError("NOT_FOUND", "Không tìm thấy căn cứ. Hãy kiểm tra mã trí nhớ.");
  }
  let label: Label = "cong_khai";
  for (const row of rows) label = maxLabel(label, row.label as Label, (row.inherited ?? "cong_khai") as Label);
  if (!canSee(ctx.client, label)) throw new AioError("FORBIDDEN", "Hãy chọn căn cứ được phép xem.");
  return label;
}

/**
 * The only way to write. One transaction, and the same op_id from the same client returns the first
 * result instead of running again. The session counts as part of the request: it decides whose words were verified. Reusing an op_id for a different request is an error.
 */
export function mutate<T>(ctx: Ctx, tool: string, input: { op_id?: string; based_on?: string[] }, fn: () => T): T {
  const { op_id, ...rest } = input;
  // A work operation may build a narrower record for its inner memory write.
  // Keep its provenance on this context only for the duration of that write.
  function run() {
    if (!input.based_on?.length) return fn();
    const previous = ctx.basedOn;
    ctx.basedOn = input.based_on;
    try { return fn(); }
    finally {
      if (previous === undefined) delete ctx.basedOn;
      else ctx.basedOn = previous;
    }
  }
  return tx(ctx.db, () => {
    if (!op_id) return run();
    const hash = sha256(JSON.stringify(stable([tool, rest, ctx.client.sessionId])));
    const old = ctx.db.prepare("SELECT request_hash, result FROM op_log WHERE client=? AND op_id=?")
      .get(ctx.client.name, op_id) as { request_hash: string; result: string } | undefined;
    if (old) {
      if (old.request_hash !== hash) throw new AioError("OP_ID_REUSED", "Mã thao tác này đã dùng cho yêu cầu khác. Dùng mã mới.");
      if (input.based_on) basisLabel(ctx, input.based_on);
      return JSON.parse(old.result) as T;
    }
    const r = run();
    ctx.db.prepare("INSERT INTO op_log VALUES(?,?,?,?,?,?)")
      .run(ctx.client.name, op_id, tool, hash, JSON.stringify(r), iso(ctx.now()));
    return r;
  });
}

/** Append to the event log. Never put note text, prompts, quotes or secrets in `detail`. */
export function logEvent(ctx: Ctx, tool: string, objectId: string | null, action: string, detail: Record<string, unknown> = {}): void {
  ctx.db.prepare("INSERT INTO event(at,client,session_id,tool,object_id,action,detail) VALUES(?,?,?,?,?,?,?)")
    .run(iso(ctx.now()), ctx.client.name, ctx.client.sessionId, tool, objectId, action, JSON.stringify(detail));
}

/** Replace the search text of one object. Pass null to remove it. */
export function indexText(ctx: Ctx, kind: "work" | "memory" | "note" | "project", ref: string, text: string | null): void {
  ctx.db.prepare("DELETE FROM search_fts WHERE kind=? AND ref=?").run(kind, ref);
  if (text) ctx.db.prepare("INSERT INTO search_fts(kind,ref,body) VALUES(?,?,?)").run(kind, ref, fold(text));
}
