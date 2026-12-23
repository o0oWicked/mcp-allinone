// Creating and changing files. A change is all or nothing, keeps the bytes it replaces or removes, and
// can be undone. The walls are in files.ts.
import {
  closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  rmdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { logEvent, mutate, newId, sha256 } from "../core/db.ts";
import { AioError } from "../core/errors.ts";
import { replaceFile } from "../core/replace.ts";
import type { Ctx, Workspace } from "../core/types.ts";
import { sessionWork, workGet } from "../core/work.ts";
import { requireUndo, requireWrite } from "../core/cards.ts";
import { maskSecrets } from "../core/text.ts";
import { decode, findWorkspace, locateTarget, readChecked } from "./files.ts";

const MAX_CHANGES = 20;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Old and new bytes of one call are held in memory together. */
const MAX_CALL_BYTES = 200 * 1024 * 1024;
const KEEP_DAYS = 30;
const KEEP_BYTES = 500 * 1024 * 1024;
const KEEP_LAST = 20;
export const MASK = "[đã che]";
/** Files a program builds itself: text written into them would only break them. */
const BUILT = /\.(docx|docm|xlsx|xlsm|pptx|pdf)$/i;
const OLD_BINARY = /\.(doc|xls|ppt)$/i;
const CHANGE_ID = /^chg_[0-9a-f]{10}$/;

export type Change = { workspace: string; path: string } & (
  | { action: "tao"; text: string }
  | { action: "sua"; expected_hash: string; edits: { old: string; new: string }[] }
  | { action: "thay"; expected_hash: string; text: string }
  | { action: "chuyen"; expected_hash: string; to: string }
  | { action: "xoa"; expected_hash: string });
export interface ChangedFile { workspace: string; path: string; action: string; hash: string | null; lines?: number }
export interface ChangeResult { work_id?: string | null; change_id: string; files: ChangedFile[]; readback: string }

/** One file going from one state to another; null means there is no file. A move is two of these. */
export interface Step {
  workspace: Workspace;
  /** The path as asked, to check the walls again just before writing. */
  asked: string;
  path: string;
  root: string;
  full: string;
  action: string;
  before: Buffer | null;
  after: Buffer | null;
  lines?: number;
}

interface Entry { workspace: string; root: string; path: string; before: string | null; after: string | null }
interface Manifest {
  id: string; at: number; tool: string; client: string; work_id: string | null; state: "dang_ghi" | "xong";
  entries: Entry[];
  /** Folders this change made, as full paths, outermost first. */
  folders: string[];
}

// ---------- the store of earlier bytes ----------

/** `<AIO home>/data/changes`, found from where the ledger is. */
function storeDir(ctx: Ctx): string {
  const ledger = ctx.db.location();
  if (!ledger) throw new AioError("INVALID", "Sổ đang chạy trong bộ nhớ nên không có chỗ giữ bản cũ. Không ghi file khi chưa hoàn tác được.");
  return join(dirname(ledger), "changes");
}

function writeDurably(path: string, data: Buffer | string): void {
  const fd = openSync(path, "wx");
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function saveManifest(dir: string, manifest: Manifest): void {
  const temp = join(dir, `manifest.${newId("t")}`);
  writeDurably(temp, JSON.stringify(manifest));
  replaceFile(temp, join(dir, "manifest.json"));
}

/** Old copies go after 30 days, or oldest first above 500 MB. The last 20 changes always stay. */
export function pruneChanges(store: string, now: number): number {
  const kept: { dir: string; at: number; bytes: number }[] = [];
  for (const name of readdirSync(store)) {
    if (!CHANGE_ID.test(name)) continue;
    const dir = join(store, name);
    try {
      const files = readdirSync(dir);
      const bytes = files.reduce((sum, f) => sum + statSync(join(dir, f)).size, 0);
      let at: number;
      try {
        at = (JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest).at;
      } catch {
        at = statSync(dir).mtimeMs;
      }
      kept.push({ dir, at, bytes });
    } catch { /* being written or removed by another process */ }
  }
  kept.sort((a, b) => b.at - a.at);
  let total = kept.reduce((sum, k) => sum + k.bytes, 0);
  let removed = 0;
  for (let i = kept.length - 1; i >= KEEP_LAST; i--) {
    const old = kept[i]!;
    if (now - old.at <= KEEP_DAYS * 86_400_000 && total <= KEEP_BYTES) continue;
    try {
      rmSync(old.dir, { recursive: true, force: true, maxRetries: 3 });
      total -= old.bytes;
      removed++;
    } catch { /* tried again after the next change */ }
  }
  return removed;
}

// ---------- applying ----------

const hashOf = (data: Buffer | null): string | null => (data === null ? null : sha256(data));
const current = (full: string): Buffer | null => (lstatSync(full, { throwIfNoEntry: false }) ? readFileSync(full) : null);

/** Puts `data` at `full`. `fresh`: there must be no file there, and none is ever replaced. */
function place(full: string, data: Buffer, temp: string, fresh: boolean): void {
  writeDurably(temp, data);
  try {
    if (!fresh) return replaceFile(temp, full);
    try {
      linkSync(temp, full); // fails when something is there, unlike a rename
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST" || existsSync(full)) throw e;
      replaceFile(temp, full); // a disk without hard links
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

const tempName = (full: string, id: string, i: number): string => join(dirname(full), `.aio-${id}-${i}.tmp`);

/** Folders that must be made before `files` can be written, outermost first. */
function missingFolders(files: string[]): string[] {
  // Keyed without case: two spellings of one new folder are one folder.
  const missing = new Map<string, string>();
  for (const file of files)
    for (let dir = dirname(file); !existsSync(dir); dir = dirname(dir)) if (!missing.has(dir.toLowerCase())) missing.set(dir.toLowerCase(), dir);
  return [...missing.values()].sort((a, b) => a.length - b.length);
}

function removeEmpty(folders: string[]): void {
  for (const folder of [...folders].reverse()) {
    try {
      rmdirSync(folder); // only ever removes an empty folder
    } catch { /* something is in it, so it stays */ }
  }
}

function ioError(e: unknown, path: string): AioError {
  if (e instanceof AioError) return e;
  const code = (e as NodeJS.ErrnoException).code ?? "lỗi lạ";
  const why = code === "EEXIST" ? "đã có file ở đó" : code === "EPERM" || code === "EACCES" || code === "EBUSY"
    ? "file đang mở trong chương trình khác hoặc chỉ cho đọc; đóng lại rồi thử" : `lỗi ${code}`;
  return new AioError("INVALID", `Không ghi được "${path}": ${why}.`);
}

interface Applied { id: string; folders: string[]; dir: string; restore: () => string[] }

/** Writes every step or none. The earlier bytes and a manifest are on disk before anything is touched. */
function apply(ctx: Ctx, tool: string, workId: string | null, steps: Step[]): Applied {
  if (steps.reduce((sum, s) => sum + (s.before?.length ?? 0) + (s.after?.length ?? 0), 0) > MAX_CALL_BYTES)
    throw new AioError("TOO_LARGE", "Các file trong một lần đổi quá lớn. Chia thành nhiều lần.");
  const id = newId("chg");
  const dir = join(storeDir(ctx), id);
  const folders = missingFolders(steps.filter((s) => s.after !== null).map((s) => s.full));
  const manifest: Manifest = {
    id, at: ctx.now(), tool, client: ctx.client.name, work_id: workId, state: "dang_ghi", folders,
    entries: steps.map((s) => ({ workspace: s.workspace.name, root: s.root, path: s.path, before: hashOf(s.before), after: hashOf(s.after) })),
  };
  mkdirSync(dir, { recursive: true });
  try {
    steps.forEach((s, i) => s.before && writeDurably(join(dir, `${i}.bin`), s.before));
    saveManifest(dir, manifest);
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw ioError(e, "bản lưu để hoàn tác");
  }

  const touched: number[] = [];
  /** Puts back what was changed. Returns the paths that could not be put back. */
  const restore = (): string[] => {
    const failed: string[] = [];
    for (const i of [...touched].reverse()) {
      const s = steps[i]!;
      try {
        if (hashOf(current(s.full)) === hashOf(s.before)) continue;
        if (s.before === null) rmSync(s.full);
        else place(s.full, s.before, tempName(s.full, id, i), s.after === null);
      } catch {
        failed.push(s.path);
      }
    }
    removeEmpty(folders);
    if (!failed.length) rmSync(dir, { recursive: true, force: true });
    return failed;
  };

  let at = steps[0]!.path;
  try {
    for (const folder of folders) mkdirSync(folder);
    // Everything new is written before anything is removed, so a move never leaves the bytes nowhere.
    const order = steps.map((_, i) => i).sort((a, b) => Number(steps[a]!.after === null) - Number(steps[b]!.after === null));
    for (const i of order) {
      const s = steps[i]!;
      at = s.path;
      const target = locateTarget(ctx, s.workspace, s.asked);
      if (target.full.toLowerCase() !== s.full.toLowerCase() || hashOf(current(s.full)) !== hashOf(s.before))
        throw new AioError("STALE_REVISION", `"${s.path}" vừa bị đổi trong lúc đang ghi. Đọc lại rồi làm lại.`);
      touched.push(i);
      if (s.after === null) rmSync(s.full);
      else place(s.full, s.after, tempName(s.full, id, i), s.before === null);
    }
    for (const s of steps) {
      at = s.path;
      if (hashOf(current(s.full)) !== hashOf(s.after))
        throw new AioError("INVALID", `Đọc lại "${s.path}" không khớp nội dung định ghi.`);
    }
    saveManifest(dir, { ...manifest, state: "xong" });
  } catch (e) {
    const failed = restore();
    const error = ioError(e, at);
    if (!failed.length) throw new AioError(error.code, `${error.message} Chưa file nào bị đổi.`, error.detail);
    throw new AioError(error.code, `${error.message} Chưa khôi phục được: ${failed.join(", ")}. Gọi file_change với undo_change_id "${id}".`, { change_id: id });
  }
  return { id, folders, dir, restore };
}

/**
 * The one way a file gets written. `plan` checks everything and says what should change; `check` looks
 * at the result and says what was verified, and throwing there puts the earlier files back.
 */
export function commit(ctx: Ctx, o: {
  tool: string;
  input: { op_id?: string; work_id?: string };
  plan: () => Step[];
  check: (steps: Step[]) => string;
  after?: (folders: string[]) => void;
}): ChangeResult {
  let applied: Applied | undefined;
  let result: ChangeResult;
  try {
    result = mutate(ctx, o.tool, o.input, () => {
      if (o.input.work_id) workGet(ctx, o.input.work_id);
      const steps = o.plan();
      const workId = o.input.work_id ?? sessionWork(ctx, steps.map(s => s.workspace.name));
      applied = apply(ctx, o.tool, workId, steps);
      const readback = `${o.check(steps)} ${steps.some((s) => s.before !== null) ? "Bản trước được giữ lại, hoàn" : "Hoàn"} tác bằng file_change với undo_change_id là "${applied.id}".`;
      const files = steps.map((s): ChangedFile => ({
        workspace: s.workspace.name, path: s.path, action: s.action, hash: hashOf(s.after),
        ...(s.lines === undefined ? {} : { lines: s.lines }),
      }));
      logEvent(ctx, o.tool, workId ?? applied.id, "ghi", {
        change_id: applied.id, files: files.map(({ workspace, path, action, hash }) => ({ workspace, path, action, hash })),
      });
      return { change_id: applied.id, work_id: workId, files, readback };
    });
  } catch (e) {
    // The files were written but the ledger refused: they go back.
    applied?.restore();
    throw e;
  }
  if (!applied && result.work_id) workGet(ctx, result.work_id);
  if (applied) {
    o.after?.(applied.folders);
    try {
      pruneChanges(storeDir(ctx), ctx.now());
    } catch { /* never fails a change that is done */ }
  }
  return result;
}

// ---------- text ----------

function refuseMask(text: string, path: string): void {
  if (text.includes(MASK))
    throw new AioError("INVALID", `Nội dung cho "${path}" còn chỗ "${MASK}": đó là phần bị che khi đọc, ghi lại sẽ mất mật khẩu thật. Dùng sua với đoạn không chứa chỗ bị che.`);
}

function encodable(text: string, path: string): string {
  if (!text.isWellFormed() || text.includes("\0"))
    throw new AioError("INVALID", `Nội dung cho "${path}" có ký tự không ghi được vào file văn bản.`);
  return text;
}

/** How a text file is stored, so that writing it back changes nothing but what was asked. */
function openText(data: Buffer, path: string) {
  if (BUILT.test(path))
    throw new AioError("INVALID", `"${path}" là file Word, Excel, PowerPoint hoặc PDF: không sửa bằng chữ. Dùng document_create tạo file mới.`);
  const decoded = decode(data);
  if ("why" in decoded) throw new AioError("INVALID", `Không sửa được "${path}": ${decoded.why}.`);
  const text = decoded.text;
  const le = data[0] === 0xff && data[1] === 0xfe;
  const be = data[0] === 0xfe && data[1] === 0xff;
  const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
  const crlf = text.includes("\r\n") && !/(?<!\r)\n/.test(text);
  const lf = !text.includes("\r\n") && text.includes("\n");
  return {
    text,
    /** Line endings of a string given by the client, made the same as the file's. Mixed files take it as it is. */
    like: (given: string): string => (crlf || lf ? given.replaceAll("\r\n", "\n") : given),
    /** The file's own line endings removed, for matching; `join` puts them back. */
    split: (): string => (crlf ? text.replaceAll("\r\n", "\n") : text),
    join: (edited: string): string => (crlf ? edited.replaceAll("\n", "\r\n") : edited),
    bytes(out: string): Buffer {
      if (le) return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(out, "utf16le")]);
      if (be) return Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(out, "utf16le").swap16()]);
      return Buffer.from((bom ? "\uFEFF" : "") + out.replace(/^\uFEFF/, ""), "utf8");
    },
  };
}

/** The text with every line that a read would mask blanked out, position for position: what `old` may match. */
function readable(text: string, path: string): string {
  const lines = text.split("\n");
  const masked = maskSecrets(text).split("\n");
  if (lines.length !== masked.length) throw new AioError("INVALID", `Không sửa từng đoạn được "${path}" vì có mật khẩu hoặc khoá trong file. Người dùng tự sửa.`);
  return lines.map((l, i) => (l === masked[i] ? l : "\0".repeat(l.length))).join("\n");
}

function edited(data: Buffer, path: string, edits: { old: string; new: string }[]): { bytes: Buffer; text: string } {
  if (!edits.length) throw new AioError("INVALID", `"${path}": sua cần ít nhất một cặp old, new.`);
  const file = openText(data, path);
  let text = file.split();
  edits.forEach((edit, i) => {
    const old = file.like(edit.old);
    const next = file.like(edit.new);
    refuseMask(next, path);
    if (!old) throw new AioError("INVALID", `"${path}", sửa số ${i + 1}: old đang trống.`);
    const seen = readable(text, path);
    let count = 0;
    for (let at = seen.indexOf(old); at >= 0 && count < 1000; at = seen.indexOf(old, at + 1)) count++;
    if (count !== 1)
      throw new AioError("INVALID", `"${path}", sửa số ${i + 1}: đoạn old xuất hiện ${count} lần, phải đúng 1 lần. ${
        count ? "Lấy đoạn dài hơn cho khỏi trùng." : `Đọc lại file rồi chép đúng từng ký tự. Dòng có "${MASK}" thì không sửa được, chọn đoạn không chạm dòng đó.`} Chưa file nào bị đổi.`);
    const at = seen.indexOf(old);
    text = text.slice(0, at) + next + text.slice(at + old.length);
  });
  const out = file.join(encodable(text, path));
  return { bytes: file.bytes(out), text: out };
}

const lineCount = (text: string): number => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

// ---------- file_change ----------

function sized(data: Buffer, path: string): Buffer {
  if (data.length > MAX_FILE_BYTES) throw new AioError("TOO_LARGE", `Nội dung "${path}" lớn hơn ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  return data;
}

function planChange(ctx: Ctx, change: Change): Step[] {
  const ws = findWorkspace(ctx, change.workspace, "sua");
  const target = locateTarget(ctx, ws, change.path);
  const path = target.segments.join("/");
  const step = { workspace: ws, asked: change.path, path, root: target.root, full: target.full, action: change.action };

  if (change.action === "tao") {
    requireWrite(ctx, ws, target.segments, "tao");
    if (target.exists) throw new AioError("INVALID", `"${path}" đã có. Dùng sua hoặc thay kèm expected_hash, hoặc chọn tên khác.`);
    if (BUILT.test(path) || OLD_BINARY.test(path))
      throw new AioError("INVALID", `"${path}" là loại file không tạo bằng chữ được. Word và Excel thì dùng document_create.`);
    refuseMask(change.text, path);
    const data = sized(Buffer.from(encodable(change.text, path), "utf8"), path);
    return [{ ...step, before: null, after: data, lines: lineCount(change.text) }];
  }

  if (change.action !== "chuyen") requireWrite(ctx, ws, target.segments, "doi");
  if (!target.exists) throw new AioError("NOT_FOUND", `Không thấy "${path}". Tạo mới thì dùng action "tao".`);
  const { data } = readChecked(ws, change.path, MAX_FILE_BYTES);
  const hash = sha256(data);
  if (change.expected_hash !== hash)
    throw new AioError("STALE_REVISION", `"${path}" đã khác với lúc đọc (mã băm hiện tại ${hash}). Đọc lại bằng file_read rồi làm lại.`, { current_hash: hash });

  if (change.action === "xoa") return [{ ...step, before: data, after: null }];
  if (change.action === "sua") {
    const result = edited(data, path, change.edits);
    return [{ ...step, before: data, after: sized(result.bytes, path), lines: lineCount(result.text) }];
  }
  if (change.action === "thay") {
    const file = openText(data, path);
    refuseMask(change.text, path);
    const out = file.join(file.like(encodable(change.text, path)));
    return [{ ...step, before: data, after: sized(file.bytes(out), path), lines: lineCount(out) }];
  }

  if (change.action !== "chuyen") throw new AioError("INVALID", `Không có action này cho "${path}": chọn tao, sua, thay, chuyen hoặc xoa.`);
  const to = locateTarget(ctx, ws, change.to);
  const dest = to.segments.join("/");
  requireWrite(ctx, ws, target.segments, "di", to.segments);
  requireWrite(ctx, ws, to.segments, "den");
  if (to.full.toLowerCase() === target.full.toLowerCase())
    throw new AioError("INVALID", `"${path}" và "${dest}" là cùng một file. Chỉ đổi chữ hoa, thường thì chuyển qua một tên khác rồi chuyển lại.`);
  if (to.exists) throw new AioError("INVALID", `Đã có "${dest}". Chọn tên đích khác.`);
  return [
    { ...step, before: data, after: null },
    { workspace: ws, asked: change.to, path: dest, root: to.root, full: to.full, action: "chuyen", before: null, after: data },
  ];
}

export function fileChange(ctx: Ctx, input: { op_id?: string; changes: Change[]; work_id?: string }): ChangeResult {
  if (!input.changes.length || input.changes.length > MAX_CHANGES)
    throw new AioError("INVALID", `Mỗi lần đổi từ 1 đến ${MAX_CHANGES} mục. Chia thành nhiều lần gọi.`);
  return commit(ctx, {
    tool: "file_change",
    input,
    plan: () => {
      const steps = input.changes.flatMap((change) => planChange(ctx, change));
      const seen = new Set<string>();
      for (const s of steps) {
        const key = s.full.toLowerCase();
        if (seen.has(key)) throw new AioError("INVALID", `"${s.path}" xuất hiện hai lần trong một lần đổi. Gộp các sửa vào một mục.`);
        seen.add(key);
      }
      return steps;
    },
    check: (steps) => {
      const written = steps.filter((s) => s.after !== null).length;
      const gone = steps.length - written;
      return `Đã kiểm: đọc lại trên đĩa, ${written} file khớp mã băm nội dung định ghi${gone ? `, ${gone} file đã xoá hoặc chuyển đi không còn ở chỗ cũ` : ""}. Chưa kiểm nội dung đúng ý hay mã chạy được.`;
    },
  });
}

// ---------- file_undo ----------

function loadManifest(ctx: Ctx, id: string): { manifest: Manifest; dir: string } {
  const gone = new AioError("NOT_FOUND", `Không còn bản lưu của thay đổi "${id}". Bản cũ chỉ giữ ${KEEP_DAYS} ngày.`);
  if (!CHANGE_ID.test(id)) throw gone;
  const dir = join(storeDir(ctx), id);
  try {
    return { manifest: JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest, dir };
  } catch {
    throw gone;
  }
}

/**
 * Puts the files of one change back. A file changed since then is left alone and named. The undo is a
 * change itself, so it can be undone, and it also finishes a change that a crash cut short.
 */
export function fileUndo(ctx: Ctx, input: { change_id: string; op_id?: string; work_id?: string }): ChangeResult {
  const { manifest, dir } = loadManifest(ctx, input.change_id);
  const kept: string[] = [];
  return commit(ctx, {
    tool: "file_undo",
    input: { ...input, ...(manifest.work_id ? { work_id: manifest.work_id } : {}) },
    plan: () => {
      const steps: Step[] = [];
      manifest.entries.forEach((entry, i) => {
        const ws = findWorkspace(ctx, entry.workspace, "sua");
        const target = locateTarget(ctx, ws, entry.path);
        if (target.root.toLowerCase() !== entry.root.toLowerCase())
          throw new AioError("FORBIDDEN", `Thư mục "${ws.name}" giờ trỏ chỗ khác so với lúc đổi nên không hoàn tác.`);
        // The user's own page may put anything back; an AI may not touch a place that is closed by now.
        if (ctx.client.name !== "console") requireUndo(ctx, ws, target.segments);
        // Left behind if the process died while writing.
        rmSync(tempName(target.full, manifest.id, i), { force: true });
        const now = target.exists ? readChecked(ws, entry.path, MAX_FILE_BYTES).data : null;
        if (hashOf(now) === entry.before) return;
        if (hashOf(now) !== entry.after) return void kept.push(entry.path);
        const before = entry.before === null ? null : readFileSync(join(dir, `${i}.bin`));
        if (hashOf(before) !== entry.before) return void kept.push(entry.path);
        steps.push({
          workspace: ws, asked: entry.path, path: entry.path, root: target.root, full: target.full,
          action: "khoi_phuc", before: now, after: before,
        });
      });
      if (!steps.length && kept.length)
        throw new AioError("STALE_REVISION", `Không hoàn tác: ${kept.join(", ")} đã bị đổi sau đó. Đọc file và sửa bằng file_change nếu vẫn muốn.`);
      if (!steps.length) throw new AioError("INVALID", "Thay đổi này đã được hoàn tác rồi, không còn gì để trả lại.");
      return steps;
    },
    check: (steps) => `Đã kiểm: đọc lại trên đĩa, ${steps.length} file đã về như trước thay đổi ${manifest.id}.${
      kept.length ? ` Giữ nguyên vì đã bị đổi sau đó: ${kept.join(", ")}.` : ""}`,
    after: () => removeEmpty(manifest.folders),
  });
}
