/**
 * Edits config/workspaces.yaml in place: comments stay, the result must load before it replaces the
 * file, and the previous file is kept. Rights and the read-only lock are enforced here, not only on the page.
 */
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isMap, isScalar, isSeq, parseDocument, stringify, type Document, type YAMLMap, type YAMLSeq } from "yaml";
import { loadSetup } from "../core/cards.ts";
import { badRoot, containsPath, erpReasons, parseWorkspaces, realFolder } from "../core/config.ts";
import { sha256 } from "../core/db.ts";
import { AioError } from "../core/errors.ts";
import { replaceFile } from "../core/replace.ts";
import { labelRank } from "../core/label.ts";
import { fold } from "../core/text.ts";
import { LABELS, RIGHTS, type Card, type Label, type Right } from "../core/types.ts";
import { workspaceError, mapProblem, syntaxError } from "./diagnostics.ts";
import { repoRoot } from "./attach.ts";

export interface FolderRow {
  chi_tiet?: string; canh_bao?: string; index: number; ten: string; duong_dan: string; quyen: string[]; nhan: string; loi: string | null;
  /** Reference only, as the file says. An ERP folder is locked even without it. */
  chi_doc: boolean; an: string[];
}
export interface FolderList { chi_tiet?: string; file: string; hash: string; entries: FolderRow[]; loi: string | null; da_tat?: Right[] }
/** Why each right beyond reading may not be switched on for a folder, or null when it may. */
export type Locks = Record<Exclude<Right, "doc">, string | null>;
export const LEVELS = ["xem", "sua", "lenh", "tat_ca"] as const;
type Level = typeof LEVELS[number];
const grants: Record<Level, Right[]> = {
  xem: ["doc"], sua: ["doc", "sua"], lenh: ["doc", "sua", "chay"], tat_ca: ["doc", "sua", "chay", "mang"],
};
export function currentLevel(e: FolderRow, erp: string | null) {
  if (e.chi_doc || erp) return "xem";
  return LEVELS.find((level) => grants[level].length === e.quyen.length && grants[level].every((r) => e.quyen.includes(r))) ?? "tuy_chinh";
}

export interface FolderChange {
  hash: string; action: "them" | "sua" | "bo";
  index?: number; ten?: string; duong_dan?: string; nhan?: Label;
  level?: Level; confirm?: boolean;
  /** The user has read what lowering the label means. */
  ha_nhan?: boolean;
}
/** A folder the user marked as customer data somewhere other than this file, such as a project source. */
export interface CustomerFolder { path: string; from: string }

const mapFile = (home: string) => join(home, "config", "ban-do.yaml");
const fileOf = (home: string) => join(home, "config", "workspaces.yaml");
const HEADER = " Thư mục AI được dùng qua AIO. Quyền mặc định là chỉ đọc; đổi trên trang điều khiển.";

function read(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new AioError("INVALID", `Không đọc được ${basename(file)}. Kiểm tra quyền đọc file.`, { chi_tiet: (e as Error).message });
  }
}

const NAMES: Record<Label, string> = { cong_khai: "Công khai", ca_nhan: "Cá nhân", noi_bo: "Nội bộ", khach_hang: "Khách hàng" };

/** Why a folder may only be declared with the khach_hang label. */
export function customerReasons(path: string, others: CustomerFolder[]): string[] {
  if (!/^[A-Za-z]:[\\/]/.test(path)) return [];
  const real = realFolder(path);
  const under = `${real.replace(/\\+$/, "")}${sep}`.toLowerCase();
  const inside = others.filter((o) => under.startsWith(`${realFolder(o.path).replace(/\\+$/, "")}${sep}`.toLowerCase()));
  const holds = others.filter((o) => `${realFolder(o.path).replace(/\\+$/, "")}${sep}`.toLowerCase().startsWith(under));
  return [...erpReasons([real]), ...inside.slice(0, 1).map((o) => `nằm trong ${o.from} mang nhãn Khách hàng`),
    ...holds.filter((o) => !inside.includes(o)).slice(0, 3).map((o) => `chứa ${o.from} mang nhãn Khách hàng`)];
}

/** Runs the real loader on a candidate text. Returns its message, or null when the text loads. */
function problem(text: string, index?: number): AioError | null {
  try {
    parseWorkspaces(text);
    return null;
  } catch (e) {
    if (e instanceof AioError) return workspaceError(e.message, index);
    throw e;
  }
}

const render = (doc: Document) => doc.toString({ lineWidth: 0, flowCollectionPadding: false });

export function pathProblem(path: string) {
  return problem(JSON.stringify([{ ten: basename(path) || path, duong_dan: path, nhan: "khach_hang", quyen: ["doc"] }]))?.message ?? null;
}

/** The list inside a parsed file. Throws when the file is not a list we can edit safely. */
function listOf(doc: Document, text: string): YAMLSeq {
  const error = doc.errors[0];
  if (error) {
    throw problem(text) ?? syntaxError("workspaces.yaml", error.message, "Danh sách thư mục", error.linePos?.[0]?.line);
  }
  if (doc.contents === null) doc.contents = doc.createNode([]) as unknown as typeof doc.contents;
  if (!isSeq(doc.contents)) throw new AioError("INVALID", "File workspaces.yaml cần là danh sách các mục có tên, đường dẫn, quyền và nhãn.");
  return doc.contents as YAMLSeq;
}

export function readFolders(home: string): FolderList {
  const file = fileOf(home);
  let text: string;
  try { text = read(file); } catch (e) {
    if (!(e instanceof AioError)) throw e;
    return { file, hash: "", entries: [], loi: e.message, ...e.detail };
  }
  const list: FolderList = { file, hash: sha256(text), entries: [], loi: null };
  if (!text.trim()) return list;
  const doc = parseDocument(text);
  let raw: unknown;
  try {
    listOf(doc, text);
    raw = doc.toJS();
  } catch (e) {
    const err = e instanceof AioError ? e : problem(text) ?? workspaceError((e as Error).message);
    return { ...list, loi: err.message, ...err.detail };
  }
  list.entries = (raw as unknown[]).map((item, index) => {
    const o = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const err = problem(stringify([item]), index);
    return {
      index,
      ten: String(o.ten ?? ""),
      duong_dan: String(o.duong_dan ?? ""),
      quyen: Array.isArray(o.quyen) ? o.quyen.map(String) : [],
      nhan: String(o.nhan ?? ""),
      loi: err?.message ?? null, ...err?.detail,
      chi_doc: o.chi_doc === true,
      an: Array.isArray(o.an) ? o.an.map(String) : [],
    };
  });
  try {
    const loaded = parseWorkspaces(text);
    for (const [i, ws] of loaded.entries()) {
      const row = list.entries[i]!;
      if (ws.label === row.nhan) continue;
      const other = loaded.find((o, j) => list.entries[j]!.nhan === ws.label &&
        (containsPath(ws.path, o.path) || containsPath(o.path, ws.path)));
      if (other) row.canh_bao = `Thư mục “${ws.name}” và “${other.name}” trùng hoặc lồng đường dẫn nhưng khác nhãn. AIO áp dụng nhãn ${NAMES[ws.label]} cho “${ws.name}”.`;
    }
    return list;
  } catch (e) {
    if (!(e instanceof AioError)) throw e;
    const err = workspaceError(e.message);
    return { ...list, loi: err.message, ...err.detail };
  }
}

/** The file as the page saw it, parsed. */
function openList(home: string, hash: string) {
  const file = fileOf(home);
  const text = read(file);
  if (hash !== sha256(text))
    throw new AioError("STALE_REVISION", "Danh sách thư mục đã thay đổi. Tải lại trang rồi thử lại.");
  const doc = parseDocument(text);
  return { file, text, doc, seq: listOf(doc, text) };
}

function itemAt(seq: YAMLSeq, index: number | undefined): YAMLMap {
  const item = seq.items[index ?? -1];
  if (!isMap(item)) throw new AioError("NOT_FOUND", "Không thấy mục này trong file. Tải lại trang.");
  return item;
}

/** Keeps the previous file, then swaps the new text in. */
function save(home: string, file: string, next: string, now: number): void {
  if (existsSync(file)) {
    const stamp = new Date(now + 7 * 3600_000).toISOString().replace(/[-:]/g, "").slice(0, 15);
    const keep = join(home, "data", "settings-backup", `${basename(file, ".yaml")}-${stamp}-${randomBytes(3).toString("hex")}.yaml`);
    mkdirSync(dirname(keep), { recursive: true });
    copyFileSync(file, keep);
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, next, "utf8");
  replaceFile(tmp, file);
}

/** Rights and map edits never leave a file the next session cannot load. */
function saveLoadable(home: string, opened: ReturnType<typeof openList>, now: number): FolderList {
  opened.seq.flow = false;
  const next = render(opened.doc);
  const why = problem(next);
  if (why) throw why;
  if (read(opened.file) !== opened.text) throw new AioError("STALE_REVISION", "Danh sách đã đổi. Hãy tải lại trang.");
  save(home, opened.file, next, now);
  return readFolders(home);
}

/** The folder AIO's own code sits in, protected like its home. */
const CODE_ROOT = resolve(import.meta.dirname, "..", "..");
const under = (path: string) => `${realFolder(path).replace(/[\\/]+$/, "")}${sep}`.toLowerCase();
const isFolder = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };

/** `others` are the other folders the user declared: one of them may be an ERP folder deep inside this one. */
export function rightLocks(home: string, path: string, others: string[] = [], customers: CustomerFolder[] = []): Locks {
  const all = (why: string): Locks => ({ sua: why, chay: why, mang: why });
  if (!/^[A-Za-z]:[\\/]/.test(path) || !isFolder(path)) return all("Không thấy thư mục này trên máy.");
  const real = realFolder(path);
  const bad = badRoot(real);
  if (bad) return all(`Thư mục ${bad}.`);
  const mine = under(real);
  const held = others.filter((o) => /^[A-Za-z]:[\\/]/.test(o) && under(o).startsWith(mine)).map(realFolder);
  const erp = erpReasons([...new Set([path, real, repoRoot(real), ...held])]);
  const erpWhy = erp.length ? "Thư mục giống hệ thống ERP nên chỉ được xem." : null;
  if (!erpWhy && customers.length && customerReasons(path, customers).length)
    return all("Chọn nhãn Khách hàng cho thư mục này trước khi mở thêm quyền.");
  const own = [home, CODE_ROOT].some((h) => mine.startsWith(under(h)) || under(h).startsWith(mine));
  const ownWhy = own ? "Thư mục này chứa hoặc thuộc AIO nên không thể chạy lệnh hay dùng mạng." : null;
  return { sua: erpWhy, chay: erpWhy ?? ownWhy, mang: erpWhy ?? ownWhy };
}

/** Why a folder is locked whatever the file says, or null. The loader applies the same test. */
export function erpLock(path: string): string | null {
  if (!/^[A-Za-z]:[\\/]/.test(path)) return null;
  const reasons = erpReasons([realFolder(path)]);
  return reasons.length ? "Thư mục giống hệ thống ERP nên luôn khóa chỉ đọc." : null;
}

const flowList = (doc: Document, values: string[]) => {
  const node = doc.createNode(values) as unknown as YAMLSeq;
  node.flow = true;
  return node;
};

function setLevel(doc: Document, item: YAMLMap, level: Level, locks: Locks, confirm?: boolean) {
  const rights = grants[level];
  const previous = (item.toJSON() as FolderRow).quyen;
  const current = item.get("chi_doc") === true || !Array.isArray(previous) ? ["doc"] : previous;
  for (const right of rights) {
    if (right !== "doc" && locks[right]) throw new AioError("FORBIDDEN", locks[right]);
  }
  if (!confirm && rights.some((r) => r === "chay" || r === "mang") && rights.some((r) => !current.includes(r)))
    throw new AioError("INVALID", "Cần xác nhận trước khi cho phép chạy lệnh hoặc dùng mạng.");
  item.set("quyen", flowList(doc, rights));
  if (level === "xem") item.set("chi_doc", true);
  else item.delete("chi_doc");
}

type LevelChange = {
  hash: string; indices: number[]; level: Level; confirm: boolean; bulk: boolean;
};

export function changeLevels(home: string, change: LevelChange, now: number, others: string[],
  customers: CustomerFolder[], record: (index: number, rights: Right[], locked: boolean) => void) {
  const { hash, indices, level, confirm, bulk } = change;
  const opened = openList(home, hash);
  if (bulk && !confirm) throw new AioError("INVALID", "Cần xác nhận trước khi mở toàn quyền.");
  const invalid = bulk && problem(opened.text);
  if (invalid) throw invalid;
  let changed = false;
  for (const index of new Set(indices)) {
    const item = itemAt(opened.seq, index);
    const path = String(item.get("duong_dan") ?? "");
    const locks = rightLocks(home, path, others, item.get("nhan") === "khach_hang" ? [] : customers);
    const erp = erpLock(path);
    if (bulk && (erp || currentLevel(item.toJSON() as FolderRow, erp) === "tat_ca")) continue;
    if (bulk && locks.mang) {
      // Protected locations are never elevated, even if submitted explicitly.
      if (rightLocks(home, path, others).mang) continue;
      throw new AioError("FORBIDDEN", locks.mang);
    }
    if (erp) throw new AioError("FORBIDDEN", erp);
    setLevel(opened.doc, item, level, locks, confirm);
    // A failed log insert or loader check rolls back all pending events before any file is replaced.
    record(index, grants[level], level === "xem");
    changed = true;
  }
  return changed ? saveLoadable(home, opened, now) : readFolders(home);
}

export const settingsHash = (file: string) => sha256(read(file));
export function mapHash(home: string) {
  // loadSetup still supplies the per-folder read error. No revision can be edited.
  try { return settingsHash(mapFile(home)); } catch (e) {
    if (e instanceof AioError) return null;
    throw e;
  }
}

export function changeMode(home: string, change: { hash: string; mapHash: string; index: number; path: string; mode: Card["sua"] },
  now: number, others: string[], customers: CustomerFolder[]) {
  const opened = openList(home, change.hash);
  const entry = itemAt(opened.seq, change.index).toJSON() as FolderRow;
  const file = mapFile(home);
  const text = read(file);
  const stale = () => new AioError("STALE_REVISION", "Quy tắc hoặc thư mục đã thay đổi. Tải lại trang rồi thử lại.");
  if (sha256(text) !== change.mapHash) throw stale();
  const locked = erpLock(entry.duong_dan) ?? rightLocks(home, entry.duong_dan, others, entry.nhan === "khach_hang" ? [] : customers).sua;
  if (locked || entry.chi_doc || !entry.quyen?.includes("sua"))
    throw new AioError("FORBIDDEN", locked ?? "Thư mục chưa cho sửa file.");
  const doc = parseDocument(text);
  if (doc.errors.length) throw syntaxError("ban-do.yaml", doc.errors[0]!.message, "Bản đồ của “" + entry.ten + "”", doc.errors[0]!.linePos?.[0]?.line);
  const names = isMap(doc.contents) ? doc.contents.items.map((p) => String(p.key)).filter((k) => fold(k) === fold(entry.ten)) : [];
  const folder = names.length === 1 ? doc.get(names[0], true) : null;
  const parts = isMap(folder) && !folder.anchor ? folder.get("ngan", true) : null;
  const key = isMap(parts) && parts.items.find((p) =>
    String(p.key).trim().split(/[\\/]+/).filter((s) => s && s !== ".").join("/") === change.path)?.key;
  const cardNode = key && isMap(parts) && !parts.anchor ? parts.get(key, true) : null;
  const node = isMap(cardNode) && !cardNode.anchor ? cardNode.get("sua", true) : null;
  if (!isScalar(node) || !node.range || node.anchor)
    throw new AioError("INVALID", "Không tìm thấy quy tắc riêng cho phần này.");
  // Replace just the value token, leaving spacing, comments, key order and line endings intact.
  const [start, end] = node.range;
  const before = node.value;
  const next = text.slice(0, start) + change.mode + text.slice(end);
  // loadSetup reads from a home, so validate the two files together in an isolated staging directory.
  const stage = mkdtempSync(join(tmpdir(), "aio-map-"));
  try {
    mkdirSync(join(stage, "config"));
    writeFileSync(fileOf(stage), opened.text);
    writeFileSync(mapFile(stage), next);
    const setup = loadSetup(stage);
    const card = setup.workspaces[change.index]?.map?.the.find((c) => c.path === change.path);
    const broken = setup.workspaces.find(w => w.mapError);
    if (broken) throw mapProblem(broken.name, broken.mapError!);
    if (setup.notes.length) throw problem(opened.text) ?? workspaceError(setup.notes[0]!);
    if (card?.sua !== change.mode)
      throw new AioError("INVALID", "Không tìm thấy cách sửa đã chọn trong bản đồ của “" + entry.ten + "”.");
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  if (read(opened.file) !== opened.text || read(file) !== text) throw stale();
  save(home, file, next, now);
  return { action: "doi_cach_sua", name: entry.ten, truoc: { path: change.path, sua: before }, sau: { path: change.path, sua: change.mode } };
}

/** Names or paths AI never sees inside a folder. The loader decides what a valid one looks like. */
export function changeHidden(home: string, change: { hash: string; index: number; an: string[] }, now: number): FolderList {
  const opened = openList(home, change.hash);
  const item = itemAt(opened.seq, change.index);
  const an = [...new Set(change.an.map((s) => s.trim()).filter(Boolean))];
  if (an.length) item.set("an", flowList(opened.doc, an));
  else item.delete("an");
  return saveLoadable(home, opened, now);
}

export function changeFolders(home: string, change: FolderChange, now: number, customers: CustomerFolder[] = [], declared: string[] = []): FolderList {
  const { file, text, doc, seq } = openList(home, change.hash);
  let dropped: Right[] = [];
  if (!text.trim()) doc.commentBefore = HEADER;

  let edited: YAMLMap | null = null;
  if (change.action !== "them") {
    const item = itemAt(seq, change.index);
    if (change.action === "bo") seq.items.splice(change.index!, 1);
    else edited = item;
  }
  if (change.action !== "bo") {
    const ten = String(change.ten ?? "").trim();
    const duong_dan = String(change.duong_dan ?? "").trim().replace(/^"(.*)"$/, "$1");
    if (!ten) throw new AioError("INVALID", "Đặt tên cho thư mục.");
    if (!duong_dan) throw new AioError("INVALID", "Nhập đường dẫn đầy đủ của thư mục.");
    if (!LABELS.includes(change.nhan as Label)) throw new AioError("INVALID", "Chọn một nhãn.");
    const nhan = change.nhan as Label;
    const others = seq.items.filter((item): item is YAMLMap => item !== edited && isMap(item));
    // Checked against the whole list here, because the loader stops at the first broken entry.
    if (others.some((o) => fold(String(o.get("ten") ?? "")) === fold(ten)))
      throw new AioError("INVALID", `Tên "${ten}" trùng với một mục khác (không phân biệt hoa thường và dấu).`);
    const bad = /^[A-Za-z]:[\\/]/.test(duong_dan) && badRoot(realFolder(duong_dan));
    if (bad) throw new AioError("INVALID", "Thư mục “" + ten + "” " + bad + ".");
    const marked = others.filter((o) => o.get("nhan") === "khach_hang")
      .map((o) => ({ path: String(o.get("duong_dan") ?? ""), from: `thư mục “${String(o.get("ten") ?? "")}”` }));
    const reasons = nhan === "khach_hang" ? [] : customerReasons(duong_dan, [...marked, ...customers]);
    if (reasons.length) throw new AioError("INVALID", `Thư mục “${ten}” chỉ khai được với nhãn Khách hàng: ${reasons.join("; ")}.`);
    const before = edited?.get("nhan") as Label | undefined;
    if (before && LABELS.includes(before) && labelRank(nhan) < labelRank(before) && !change.ha_nhan) {
      throw new AioError("INVALID", `Hạ nhãn từ ${NAMES[before]} xuống ${NAMES[nhan]} cần xác nhận: từ lần gọi kế tiếp, những gì AI đọc ở đây ` +
        (before === "khach_hang" ? "ChatGPT và Gemini đọc được, kể cả những gì AI ghi lại từ đó." : "được coi là ít cần giữ kín hơn."));
    }
    if (edited) {
      // Rights were given to a folder, not to a name: pointing the entry elsewhere takes them back.
      const was = String(edited.get("duong_dan") ?? "");
      const quyen = (edited.toJSON() as { quyen?: unknown }).quyen;
      const extra = Array.isArray(quyen) ? RIGHTS.filter((r) => r !== "doc" && quyen.includes(r)) : [];
      if (extra.length && realFolder(was).toLowerCase() !== realFolder(duong_dan).toLowerCase()) {
        edited.set("quyen", flowList(doc, ["doc"]));
        dropped = extra;
      }
      edited.set("ten", ten);
      edited.set("duong_dan", duong_dan);
      edited.set("nhan", change.nhan);
    } else if (change.action === "them") {
      edited = doc.createNode({ ten, duong_dan, nhan }) as unknown as YAMLMap;
      setLevel(doc, edited, change.level ?? "xem", rightLocks(home, duong_dan, declared), change.confirm);
      seq.items.push(edited);
    } else {
      throw new AioError("INVALID", "Thao tác không hợp lệ.");
    }
  }
  seq.flow = false;

  const next = render(doc);
  const why = problem(next);
  if (why) {
    // A file that already fails to load may still be repaired one entry at a time.
    const wasBroken = text.trim() !== "" && problem(text) !== null;
    const own = change.action === "bo" ? null : problem(JSON.stringify([edited!.toJSON()]), change.index);
    if (!wasBroken || own) throw own ?? why;
  }
  if (read(file) !== text) throw new AioError("STALE_REVISION", "Danh sách đã đổi. Hãy tải lại trang.");
  save(home, file, next, now);
  return { ...readFolders(home), ...(dropped.length && { da_tat: dropped }) };
}
