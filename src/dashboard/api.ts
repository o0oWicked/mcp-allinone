/**
 * What the console page can ask for. These are the user's buttons: nothing here is an MCP tool.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { agendaGet, type AgendaRange } from "../assistant/agenda.ts";
import { quickChange } from "../assistant/change.ts";
import { checkBackup, lastGoodBackup, saveCopy } from "../core/backup.ts";
import { callSummary } from "../core/calls.ts";
import { CEILINGS, REMOTE, readCeiling, setClientCeiling, type Remote } from "../core/clients.ts";
import { loadSetup, MODE_WORDS } from "../core/cards.ts";
import { realFolder, SECRET_DIRS } from "../core/config.ts";
import { logEvent, mutate } from "../core/db.ts";
import { AioError } from "../core/errors.ts";
import { memorySearch } from "../core/memory.ts";
import { exportMarkdown } from "../core/mirror.ts";
import { projectList, projectSave, projectSources } from "../core/project.ts";
import { reviewDecide, reviewList } from "../core/review.ts";
import { DAY, iso } from "../core/time.ts";
import { fold } from "../core/text.ts";
import { LABELS, WRITE_MODES, type Ctx } from "../core/types.ts";
import { attachStatus, changeAttachment, describePlan, repoRoot, sensitive, type Action, type App, type AttachEnv } from "./attach.ts";
import { CHANGE_ID, jobsDir, listChanges, listJobs, loadModule, type Loader } from "./jobs.ts";
import {
  changeFolders, changeHidden, changeLevels, changeMode, currentLevel, customerReasons, erpLock,
  LEVELS, mapHash, pathProblem, readFolders, rightLocks, settingsHash, type FolderList, type FolderRow,
} from "./settings.ts";
import { decisionBook, folderMaps, eventSentence } from "./views.ts";

export interface Console { home: string; db: DatabaseSync; now: () => number; attach: AttachEnv; load?: Loader }
export type Route = (app: Console, query: URLSearchParams, body: unknown) => unknown;

const PAGE = 100;

function context(app: Console): Ctx {
  // A broken file is shown on the folders page; the rest of the console keeps working.
  const { workspaces } = loadSetup(app.home);
  return { db: app.db, now: app.now, workspaces, client: { name: "console", maxLabel: "khach_hang", sessionId: null } };
}

function input<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  throw new AioError("INVALID", `Dữ liệu gửi lên thiếu hoặc sai ở "${r.error.issues[0]!.path.join(".") || "gốc"}". Tải lại trang rồi thử lại.`);
}

const log = (ctx: Ctx, action: string, detail: Record<string, unknown> = {}, objectId: string | null = null) =>
  mutate(ctx, "console", {}, () => logEvent(ctx, "console", objectId, action, detail));

interface Recorded { action: string; name: string; truoc: unknown; sau: unknown }

/**
 * One event for every change of what AI may do. The file is written while the ledger is already held,
 * so a change that cannot be saved leaves no record, and a busy ledger stops the change itself.
 */
function recorded<T>(app: Console, write: (record: (event: Recorded) => void) => T, describe?: (result: T) => Recorded): T {
  const ctx = context(app);
  return mutate(ctx, "console", {}, () => {
    const record = ({ action, name, truoc, sau }: Recorded) => logEvent(ctx, "settings", name, action, { truoc, sau });
    const result = write(record);
    if (describe) record(describe(result));
    return result;
  });
}

// ---------------------------------------------------------------- today

const today: Route = (app, query) => {
  const ctx = context(app);
  const range = (query.get("range") ?? "tuan_nay") as AgendaRange;
  const { text: _, ...agenda } = agendaGet(ctx, { range }, 4000);
  const inbox = app.db.prepare(`SELECT n.id, n.raw, n.client, n.created_at, p.name AS project FROM note n
    LEFT JOIN project p ON p.id=n.project_id WHERE n.status='hop_thu' ORDER BY n.created_at DESC, n.rowid DESC LIMIT ${PAGE}`).all();
  const active = app.db.prepare(`SELECT w.title, p.name AS project, w.next_step, w.updated_at FROM work w
    LEFT JOIN project p ON p.id=w.project_id WHERE w.status IN ('mo','dang_lam','dang_cho')
    ORDER BY w.updated_at DESC, w.rowid DESC LIMIT 8`).all();
  const queue = reviewList(ctx, { limit: 1 });
  const needsReview = !!(queue.candidates.length || queue.conflicts.length || queue.stale.length);
  let lastBackup: number | null = null;
  try { lastBackup = lastGoodBackup(backupDir(app))?.at ?? null; } catch { /* Warn below. */ }
  const now = app.now();
  return { ...agenda, inbox, active, needsReview, calls: callSummary(app.db.location(), now),
    lastBackup, backupLate: lastBackup === null || now - lastBackup > DAY };
};

/** What the buttons on that page may do, and the sentence each one records. */
const PRESSED = { xong: "Bấm Xong trên trang điều khiển", gan_du_an: "Bấm Xếp vào dự án trên trang điều khiển", hoan_tac: "Bấm Hoàn tác trên trang điều khiển" };
const quickInput = z.strictObject({
  target_id: z.string().max(80), action: z.enum(["xong", "gan_du_an", "hoan_tac"]),
  project: z.string().max(200).optional(), confirm: z.boolean().optional(),
});

const change: Route = (app, _, body) => {
  const i = input(quickInput, body);
  return quickChange(context(app), { ...i, raw: PRESSED[i.action] });
};

// ---------------------------------------------------------------- folders

const folderChange = z.strictObject({
  hash: z.string(), action: z.enum(["them", "sua", "bo"]), index: z.int().min(0).optional(),
  ten: z.string().max(100).optional(), duong_dan: z.string().max(600).optional(), nhan: z.enum(LABELS).optional(),
  ha_nhan: z.boolean().optional(), level: z.enum(LEVELS).optional(), confirm: z.boolean().optional(),
});

/** Folders the user declared, in the list or as a project source. */
function declared(app: Console, list: FolderList): string[] {
  const ctx = context(app);
  return [...list.entries.map((e) => e.duong_dan),
    ...projectList(ctx).items.flatMap((p) => projectSources(ctx, p.id).filter((s) => s.kind !== "doc").map((s) => s.path))];
}

/** The list with, for each folder, its map, its lock and why a right cannot be switched on. */
function withLocks(app: Console, list: FolderList) {
  const others = declared(app, list);
  const customers = customerFolders(app, list.entries);
  const revision = mapHash(app.home);
  const maps = folderMaps(app.home);
  const none = { chua: null, dung_khi: null, ban_do: null, loi_ban_do: null };
  return {
    ...list, mapHash: revision, modes: MODE_WORDS,
    entries: list.entries.map((e) => {
      const erp = erpLock(e.duong_dan);
      return { ...e, ...(maps.get(fold(e.ten)) ?? none), erp, level: currentLevel(e, erp), khoa: rightLocks(app.home, e.duong_dan, others, e.nhan === "khach_hang" ? [] : customers) };
    }),
  };
}

const snapshot = (e: FolderRow) => ({ ten: e.ten, duong_dan: e.duong_dan, nhan: e.nhan, quyen: e.quyen, chi_doc: e.chi_doc });
/** The entry as it is before a change. An index that is not there is refused by the change itself. */
const entryAt = (app: Console, index: number | undefined) => readFolders(app.home).entries[index ?? -1]!;

const folders: Route = (app) => withLocks(app, readFolders(app.home));

function projectCustomers(app: Console) {
  const ctx = context(app);
  return projectList(ctx).items.filter((p) => p.label === "khach_hang").flatMap((p) =>
    projectSources(ctx, p.id).filter((s) => s.kind !== "doc").map((s) => ({ path: s.path, from: `nguồn của dự án “${p.name}”` })));
}

function customerFolders(app: Console, entries: FolderRow[]) {
  return [...entries.filter((e) => e.nhan === "khach_hang")
    .map((e) => ({ path: e.duong_dan, from: `thư mục “${e.ten}”` })), ...projectCustomers(app)];
}

const foldersSave: Route = (app, _, body) => {
  const change = input(folderChange, body);
  const customers = projectCustomers(app);
  const paths = declared(app, readFolders(app.home));
  const before = change.action === "them" ? null : entryAt(app, change.index);
  const list = recorded(app, () => changeFolders(app.home, change, app.now(), customers, paths), (done) => {
    const after = change.action === "bo" ? null : done.entries[change.action === "them" ? done.entries.length - 1 : change.index!]!;
    return { action: `thu_muc_${change.action}`, name: (after ?? before)!.ten, truoc: before && snapshot(before), sau: after && snapshot(after) };
  });
  return withLocks(app, list);
};

const checkPath: Route = (app, query) => {
  const path = (query.get("path") ?? "").trim().replace(/^"(.*)"$/, "$1");
  const list = readFolders(app.home);
  const other = list.entries.filter((e) => String(e.index) !== query.get("index"));
  const invalid = pathProblem(path);
  const reasons = invalid ? [] : customerReasons(path, customerFolders(app, other));
  const taken = new Set(other.map((e) => fold(e.ten)));
  const base = basename(path).trim().slice(0, 94) || "Tài liệu";
  let name = base;
  for (let n = 2; taken.has(fold(name)); n++) name = base + " " + n;
  if (invalid) return { name, invalid, customer: false, erp: null, khoa: { sua: invalid, chay: invalid, mang: invalid } };
  return { name, invalid, customer: reasons.length > 0, erp: erpLock(path), khoa: rightLocks(app.home, path, declared(app, list)) };
};

const browse: Route = (_, query) => {
  const path = query.get("path");
  if (!path) {
    const drives = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (letter) => letter + ":\\").filter((drive) => existsSync(drive));
    return { drives };
  }
  const local = (p: string) => /^[A-Za-z]:[\\/]/.test(p) && !p.toLowerCase().split(/[\\/]+/).some((s) => SECRET_DIRS.includes(s));
  if (!local(path) || !local(realFolder(path))) throw new AioError("FORBIDDEN", "Hãy chọn thư mục trên ổ đĩa của máy này.");
  try {
    const here = resolve(path);
    const folders = readdirSync(here, { withFileTypes: true })
      .filter((f) => f.isDirectory() && !SECRET_DIRS.includes(f.name.toLowerCase())).map((f) => f.name)
      .sort((a, b) => a.localeCompare(b, "vi", { numeric: true }));
    return { path: here, parent: dirname(here) === here ? "" : dirname(here), folders };
  } catch {
    throw new AioError("INVALID", "Không mở được thư mục này. Hãy chọn nơi khác.");
  }
};

const revision = { hash: z.string(), index: z.int().min(0) };
const levelInput = z.strictObject({ ...revision, level: z.enum(LEVELS), confirm: z.boolean().optional() });
const fullInput = z.strictObject({ hash: z.string(), indices: z.array(revision.index).min(1), confirm: z.boolean() });
const levelsSave = (bulk: boolean): Route => (app, _, body) => {
  const change = bulk ? input(fullInput, body) : input(levelInput, body);
  const before = readFolders(app.home);
  const indices = "indices" in change ? change.indices : [change.index];
  const level = "level" in change ? change.level : "tat_ca";
  const list = recorded(app, (record) => changeLevels(app.home, {
    hash: change.hash, indices, level, confirm: !!change.confirm, bulk,
  }, app.now(), declared(app, before), customerFolders(app, before.entries), (index, quyen, chi_doc) => {
    const old = before.entries[index]!;
    record({ action: "doi_muc", name: old.ten, truoc: { quyen: old.quyen, chi_doc: old.chi_doc }, sau: { quyen, chi_doc } });
  }));
  return withLocks(app, list);
};

const modeSave: Route = (app, _, body) => {
  const change = input(z.strictObject({ ...revision, mapHash: z.string(), path: z.string().max(500), mode: z.enum(WRITE_MODES) }), body);
  const list = readFolders(app.home);
  recorded(app, () => changeMode(app.home, change, app.now(), declared(app, list), customerFolders(app, list.entries)), (event) => event);
  return withLocks(app, readFolders(app.home));
};

const hiddenInput = z.strictObject({ hash: z.string(), index: z.int().min(0), an: z.array(z.string().max(300)).max(100) });
const hiddenSave: Route = (app, _, body) => {
  const change = input(hiddenInput, body);
  const before = entryAt(app, change.index);
  const list = recorded(app, () => changeHidden(app.home, change, app.now()), (done) => {
    const after = done.entries[change.index]!;
    return { action: "doi_phan_giau", name: after.ten, truoc: { an: before.an }, sau: { an: after.an } };
  });
  return withLocks(app, list);
};

// ---------------------------------------------------------------- background jobs

/** A job whose runner died still says "running" in its file; the module knows better. */
const jobList: Route = async (app) => {
  const list = listJobs(app.home);
  const running = list.jobs.filter((j) => j.state === "dang_chay");
  const jobs = running.length ? await (app.load ?? loadModule)("jobs") : null;
  if (jobs?.jobGet) for (const row of running) {
    try {
      const now = await jobs.jobGet(context(app), { job_id: row.id });
      if (typeof now?.state === "string") row.state = now.state;
    } catch (e) { if (!(e instanceof AioError)) throw e; }
  }
  return list;
};

const jobInput = z.strictObject({ job_id: z.string().regex(/^[\w-]{1,80}$/) });

const jobStop: Route = async (app, _, body) => {
  const { job_id } = input(jobInput, body);
  if (!existsSync(join(jobsDir(app.home), job_id, "job.json"))) throw new AioError("NOT_FOUND", "Không thấy việc nền này. Tải lại trang.");
  const jobs = await (app.load ?? loadModule)("jobs");
  if (!jobs?.jobCancel) throw new AioError("INVALID", "Bản AIO này chưa có phần dừng việc nền, nên chưa dừng được từ đây.");
  const job = await jobs.jobCancel(context(app), { job_id });
  log(context(app), "viec_nen_dung", {}, job_id);
  return { state: job?.state ?? null };
};

const changeList: Route = (app) => listChanges(app.home, app.now());

const changeUndo: Route = async (app, _, body) => {
  const { change_id } = input(z.strictObject({ change_id: z.string().regex(CHANGE_ID) }), body);
  const write = await (app.load ?? loadModule)("write");
  if (!write?.fileUndo) throw new AioError("INVALID", "Bản AIO này chưa có phần hoàn tác file, nên chưa làm được từ đây.");
  const done = await write.fileUndo(context(app), { change_id });
  log(context(app), "file_hoan_tac", {}, change_id);
  return { readback: String(done.readback) };
};

// ---------------------------------------------------------------- what the apps on the shared address may read

const REMOTES = Object.keys(REMOTE) as [Remote, ...Remote[]];
const ceiling: Route = (app) => ({ apps: REMOTES.map((client) => {
  const { label, broken, file } = readCeiling(app.home, client);
  return { client, value: label, broken, hash: settingsHash(file) };
}) });

const ceilingSave: Route = (app, query, body) => {
  const i = input(z.strictObject({ hash: z.string(), client: z.enum(REMOTES), value: z.enum(CEILINGS), confirm: z.boolean().optional() }), body);
  if (i.value === "khach_hang" && !i.confirm) throw new AioError("INVALID", "Cho ứng dụng đọc dữ liệu khách hàng cần xác nhận trên trang.");
  const { label: before, file } = readCeiling(app.home, i.client);
  if (settingsHash(file) !== i.hash) throw new AioError("STALE_REVISION", "Mức đọc đã thay đổi. Hãy tải lại trang.");
  recorded(app, () => setClientCeiling(app.home, i.client, i.value, app.now()),
    () => ({ action: `${i.client}_muc`, name: i.client, truoc: { muc: before }, sau: { muc: i.value } }));
  return ceiling(app, query, undefined);
};

// ---------------------------------------------------------------- projects

const projects: Route = (app) => {
  const ctx = context(app);
  return {
    projects: projectList(ctx).items.map((p) => ({ ...p, sources: projectSources(ctx, p.id) })),
    seed_exists: existsSync(join(app.home, "config", "projects.yaml")),
  };
};

const projectInput = z.strictObject({
  project_id: z.string().optional(), expected_revision: z.int().optional(), name: z.string().max(200).optional(),
  aliases: z.array(z.string().max(200)).max(30).optional(), status: z.enum(["hoat_dong", "tam_gac", "luu_tru"]).optional(),
  goal: z.string().max(4000).nullable().optional(), review_every_days: z.int().min(1).max(3650).nullable().optional(),
  label: z.enum(LABELS).optional(),
  sources: z.array(z.strictObject({ kind: z.enum(["repo", "worktree", "folder", "doc"]), path: z.string().max(600) })).max(50).optional(),
});

const projectsSave: Route = (app, _, body) => projectSave(context(app), input(projectInput, body));

// ---------------------------------------------------------------- attach

interface KnownFolder { path: string; from: string[]; khach: boolean; khoa: string | null }
const key = (p: string) => realFolder(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** Every folder the user has told AIO about. The console never touches any other path. */
function knownFolders(app: Console): KnownFolder[] {
  const ctx = context(app);
  const found = new Map<string, KnownFolder>();
  const secret: string[] = [];
  const locked: string[] = [];
  const add = (path: string, from: string, khach: boolean) => {
    if (!path.trim()) return;
    const k = key(path);
    const f = found.get(k) ?? { path: resolve(path), from: [], khach: false, khoa: null };
    f.from.push(from);
    f.khach ||= khach;
    found.set(k, f);
    if (khach) secret.push(k);
  };
  for (const e of readFolders(app.home).entries) {
    add(e.duong_dan, `Thư mục “${e.ten}”`, e.nhan === "khach_hang");
    if (e.chi_doc && e.duong_dan.trim()) locked.push(key(e.duong_dan));
  }
  for (const p of projectList(ctx).items)
    for (const s of projectSources(ctx, p.id))
      if (s.kind !== "doc") add(s.path, `Dự án “${p.name}”`, p.label === "khach_hang");
  // A folder inside a khach_hang folder, or around one, is just as sensitive.
  for (const [k, f] of found) {
    f.khach ||= secret.some((s) => k.startsWith(s + "/") || s.startsWith(k + "/"));
    f.khoa = erpLock(f.path) ?? (locked.some((s) => k === s || k.startsWith(s + "/")) ? LOCKED : null);
  }
  return [...found.values()];
}

const reasonsFor = (f: KnownFolder) => sensitive([...new Set([f.path, realFolder(f.path), repoRoot(realFolder(f.path))])], f.khach);

/** Attaching writes settings into the folder, which is what the lock promises will not happen. Detaching stays possible. */
const LOCKED = "Thư mục đang khóa chỉ đọc nên không gắn AIO vào đây. Muốn gắn thì mở khóa trước.";
const requireUnlocked = (f: KnownFolder, action: Action) => {
  if (f.khoa && action === "gan") throw new AioError("FORBIDDEN", f.khoa);
};

function known(app: Console, path: string): KnownFolder {
  const f = knownFolders(app).find((x) => key(x.path) === key(path));
  if (!f) throw new AioError("FORBIDDEN", "Chỉ gắn hoặc gỡ ở thư mục đã khai trong mục Thư mục hoặc Dự án.");
  return f;
}

const attachList: Route = (app) => ({
  claude_ready: !!app.attach.claude,
  folders: knownFolders(app).map((f) => {
    const status = attachStatus(app.attach, f.path);
    return {
      path: f.path, real: realFolder(f.path), name: basename(f.path), from: f.from, sensitive: reasonsFor(f), ...status,
      refuse: { ...status.refuse, gan: status.refuse.gan ?? f.khoa },
    };
  }),
});

const attachQuery = z.object({ path: z.string(), app: z.enum(["claude", "codex"]), action: z.enum(["gan", "go"]) });

const attachPlan: Route = (app, query) => {
  const q = input(attachQuery, Object.fromEntries(query));
  const f = known(app, q.path);
  requireUnlocked(f, q.action as Action);
  return {
    path: f.path, real: realFolder(f.path), name: basename(f.path), sensitive: reasonsFor(f),
    changes: describePlan(app.attach, f.path, q.app as App, q.action as Action),
  };
};

const attachChange: Route = async (app, _, body) => {
  const q = input(attachQuery.extend({ confirm: z.string().max(300).optional() }), body);
  const f = known(app, q.path);
  requireUnlocked(f, q.action);
  const name = basename(f.path);
  if (reasonsFor(f).length && q.confirm?.trim().toLowerCase() !== name.toLowerCase())
    throw new AioError("FORBIDDEN", `Thư mục này nhạy cảm. Gõ đúng tên “${name}” để xác nhận.`);
  const done = await changeAttachment(app.attach, f.path, q.app, q.action);
  log(context(app), q.action === "gan" ? "gan_aio" : "go_aio", { app: q.app, folder: name });
  return { done };
};

// ---------------------------------------------------------------- memory

function scopeNames(app: Console) {
  const names = (sql: string) => Object.fromEntries((app.db.prepare(sql).all() as { id: string; name: string }[]).map((r) => [r.id, r.name]));
  return { projects: names("SELECT id, name FROM project"), works: names("SELECT id, title AS name FROM work") };
}

const review: Route = (app) => {
  const queue = reviewList(context(app), { limit: 10 });
  // reviewList names the side still in use without the words behind it; the reader needs them to choose.
  const words = app.db.prepare("SELECT quote, created_at FROM memory WHERE id=?");
  const conflicts = queue.conflicts.map((m) => ({ ...m, against: m.against.map((a) => ({ ...a, ...words.get(a.id) })) }));
  return { ...queue, conflicts, names: scopeNames(app) };
};

const search: Route = (app, query) => ({
  ...memorySearch(context(app), { query: query.get("q") ?? "", include_inactive: query.get("inactive") === "1", limit: PAGE }),
  names: scopeNames(app),
});

const decideInput = z.strictObject({
  id: z.string(), expected_revision: z.int(), action: z.enum(["xac_nhan", "thu_hoi", "giu_cai_nay"]), body: z.string().min(1).max(8000).optional(),
});
const decide: Route = (app, _, body) => reviewDecide(context(app), input(decideInput, body));

// ---------------------------------------------------------------- the decision book

const decisions: Route = (app) => decisionBook(context(app));

// ---------------------------------------------------------------- log and prompts

const events: Route = (app, query) => {
  const where = ["1"];
  const args: (string | number)[] = [];
  const client = query.get("client");
  const before = Number(query.get("before"));
  if (client) { where.push("client=?"); args.push(client); }
  if (Number.isInteger(before) && before > 0) { where.push("id<?"); args.push(before); }
  const rows = app.db.prepare(`SELECT id, at, client, tool, object_id, action, detail FROM event WHERE ${where.join(" AND ")}
    ORDER BY id DESC LIMIT ${PAGE + 1}`).all(...args);
  return {
    events: rows.slice(0, PAGE).map((row) => ({ ...row, sentence: eventSentence(row) })), more: rows.length > PAGE,
    clients: (app.db.prepare("SELECT DISTINCT client FROM event ORDER BY client").all() as { client: string }[]).map((r) => r.client),
    prompts: app.db.prepare("SELECT COUNT(*) AS count, MIN(at) AS oldest, MAX(expires_at) AS last_expiry FROM prompt_log WHERE expires_at>?")
      .get(iso(app.now())),
  };
};

const promptsDelete: Route = (app) => {
  const ctx = context(app);
  // Overwrite the freed pages, so the text does not linger in the file.
  app.db.exec("PRAGMA secure_delete=ON");
  const count = mutate(ctx, "console", {}, () => {
    const n = Number(app.db.prepare("DELETE FROM prompt_log").run().changes);
    logEvent(ctx, "console", null, "xoa_cau_nhap", { count: n });
    return n;
  });
  app.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return { deleted: count };
};

// ---------------------------------------------------------------- backups and export

const backupDir = (app: Console) => join(app.home, "data", "backups");
const checked = new Map<string, { ok: boolean; why: string }>();

const backups: Route = (app) => {
  const dir = backupDir(app);
  const names = existsSync(dir) ? readdirSync(dir).filter((f) => /^aio-.*\.db$/.test(f)) : [];
  const list = names.map((name) => {
    const path = join(dir, name);
    const s = statSync(path);
    const id = `${path}:${s.size}:${s.mtimeMs}`;
    let result = checked.get(id);
    if (!result) {
      const { ok, why } = checkBackup(path);
      checked.set(id, (result = { ok, why }));
    }
    return { name, bytes: s.size, at: new Date(s.mtimeMs).toISOString(), ...result };
  }).sort((a, b) => b.at.localeCompare(a.at));
  return { dir, backups: list, export_dir: join(app.home, "data", "markdown") };
};

const backupNow: Route = (app) => {
  const dir = backupDir(app);
  const { path, bytes, ok, why, removed } = saveCopy(app.db, dir, app.now());
  log(context(app), "sao_luu", { ok, removed });
  return { name: basename(path), bytes, ok, why, removed };
};

const exportNow: Route = (app) => exportMarkdown(context(app), join(app.home, "data", "markdown"));

export const ROUTES: Record<string, Route> = {
  "GET /api/today": today,
  "POST /api/change": change,
  "GET /api/folders": folders,
  "POST /api/folders": foldersSave,
  "POST /api/folders/level": levelsSave(false),
  "POST /api/folders/full": levelsSave(true),
  "POST /api/folders/mode": modeSave,
  "GET /api/folders/browse": browse,
  "POST /api/folders/hidden": hiddenSave,
  "GET /api/folders/check": checkPath,

  "GET /api/jobs": jobList,
  "POST /api/jobs/cancel": jobStop,
  "GET /api/changes": changeList,
  "POST /api/changes/undo": changeUndo,
  "GET /api/ceiling": ceiling,
  "POST /api/ceiling": ceilingSave,
  "GET /api/projects": projects,
  "POST /api/projects": projectsSave,
  "GET /api/attach": attachList,
  "GET /api/attach/plan": attachPlan,
  "POST /api/attach": attachChange,
  "GET /api/memory/review": review,
  "GET /api/memory/search": search,
  "POST /api/memory/decide": decide,
  "GET /api/decisions": decisions,
  "GET /api/events": events,
  "POST /api/prompts/delete": promptsDelete,
  "GET /api/backups": backups,
  "POST /api/backups": backupNow,
  "POST /api/export": exportNow,
};
