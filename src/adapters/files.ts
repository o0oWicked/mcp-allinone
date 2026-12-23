// Access to the configured workspaces: the walls, and reading. Nothing here writes; write.ts does.
import { closeSync, type Dirent, fstatSync, lstatSync, opendirSync, openSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { erpReasons, HEAVY, realFolder, SECRET_DIRS } from "../core/config.ts";
import { sha256 } from "../core/db.ts";
import { AioError } from "../core/errors.ts";
import { cardAt, cardLine, draftPlace, effectiveRights, isLocked, pathway, rightsLine } from "../core/cards.ts";
import { canSee } from "../core/label.ts";
import { fold, maskSecrets } from "../core/text.ts";
import type { Coverage, Ctx, Label, Right, Workspace } from "../core/types.ts";
import { type DocumentKind, documentKind, type Extracted, readDocx, readXlsx } from "./office.ts";
import { openContainer } from "./container.ts";
import { OCR_FILE, type Recognise, recogniser } from "./ocr.ts";
import { PDF_TIMEOUT_MS, readPdf } from "./pdf.ts";
import { readXls } from "./xls.ts";

const MAX_FILES_PER_READ = 10;
const MAX_TEXT_BYTES = 200 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SCAN_ENTRIES = 5000;
const MAX_SCAN_BYTES = 20 * 1024 * 1024;
const MAX_SCAN_MS = 2000;
const MAX_MATCH_CHARS = 300;
const MAX_GLOB_CHARS = 200;
const MAX_GLOB_VARIANTS = 16;
/** One Word or Excel file, and all PDFs of one call together. */
const MAX_DOCUMENT_MS = 5000;
const MAX_PDF_CALL_MS = 30_000;
/** Named apart from text so that search can give them their own size limit. */
const OFFICE_NAME = /\.(docx|docm|xlsx|xlsm|xls)$/i;
const PICTURE_NAME = /\.(jpe?g|png|webp|bmp)$/i;
const PROJECT_DATA = /^(runs|references|data)$/i;

const R_SECRET = "bí mật hoặc người dùng giấu (không đọc, không liệt kê)";
const R_LINK = "liên kết (không đi theo)";
const R_UNREADABLE_TEXT = "file nhị phân hoặc mã hoá không hỗ trợ";
const R_LARGE = "file lớn hơn 1 MB";
const R_LOCK = "file tạm của Word/Excel (tên bắt đầu bằng ~$), không có nội dung";
const R_PDF = "PDF: chưa tìm trong nội dung, đọc theo tên bằng file_read";
const R_PICTURE = "ảnh: chưa tìm trong nội dung, đọc theo tên bằng file_read";
const R_DOCUMENT = "tài liệu không đọc được (hỏng, có mật khẩu, định dạng cũ hoặc quá lớn)";
const R_UNOPENED = "không mở được";
const R_LIMIT = "vượt số kết quả tối đa";
const R_TIME = "chưa quét hết vì quá 2 giây";
const R_ENTRIES = `chưa quét hết vì quá ${MAX_SCAN_ENTRIES} mục`;
const R_BYTES = "chưa quét hết vì quá 20 MB nội dung";
const MASKED_NOTE = "Một số chỗ giống mật khẩu hoặc khoá đã được che ([đã che]).";

export type EntryType = "tep" | "thu_muc" | "lien_ket";
export interface WorkspaceInfo {
  name: string; rights: Workspace["rights"]; label: Label; path: string;
  quyen: string; chua: string; dung_khi: string | null; phan_hanh: NonNullable<Workspace["phan_hanh"]>;
  skill?: string[]; ngan?: NonNullable<Workspace["ngan"]>;
}
export interface Entry { path: string; type: EntryType; size?: number; modified?: string }
export interface Match { path: string; line: number; text: string; masked?: boolean }
export interface InspectInput { workspace?: string; path?: string; glob?: string; query?: string; since?: string; limit?: number }
export interface InspectResult extends Coverage { workspaces?: WorkspaceInfo[]; map?: object; card?: string; entries?: Entry[]; matches?: Match[] }
export interface ReadRequest { workspace: string; path: string; member?: string; from_line?: number; to_line?: number }
export interface FileText {
  workspace: string; path: string; hash: string; total_lines: number;
  from_line: number; to_line: number; text: string; next_line?: number; masked?: boolean;
  /** Set when `text` was taken out of a document; line numbers are lines of that text. */
  kind?: DocumentKind;
}
/** A file of a batch that could not be read; the others in the batch still are. */
export interface FileFailure extends ReadRequest { code: string; message: string }

// ---------- walls ----------

const RIGHT_NAMES: Record<Right, string> = { doc: "đọc", sua: "tạo và sửa file", chay: "chạy lệnh", mang: "dùng mạng" };

/** The one way to a workspace: it exists, its label is allowed for this client, and it grants the right. */
export function findWorkspace(ctx: Ctx, name: string, right: Right = "doc"): Workspace {
  const ws = ctx.workspaces.find((w) => fold(w.name) === fold(name));
  // One answer for both, or trying names would tell which folders exist.
  if (!ws || !canSee(ctx.client, ws.label))
    throw new AioError("NOT_FOUND", `Không có thư mục "${name}", hoặc nhãn của nó cao hơn mức ứng dụng này được xem. Gọi workspace_inspect không tham số để xem danh sách.`);
  if (right !== "doc" && ws.locked) {
    const draft = draftPlace(ctx);
    throw new AioError("FORBIDDEN", `Thư mục "${ws.name}" khóa chỉ đọc, chỉ để tham khảo: không ${RIGHT_NAMES[right]} ở đây. ${
      draft ? `Bản mới thì làm ở ${draft}.` : "Hỏi người dùng nên làm ở thư mục nào."}`);
  }
  if (right !== "doc" && ws.mapError)
    throw new AioError("FORBIDDEN", `Bản đồ của "${ws.name}" đang hỏng (${ws.mapError}) nên chỉ đọc được. Người dùng sửa config/ban-do.yaml.`);
  if (!ws.rights.includes(right)) throw new AioError("FORBIDDEN", `Thư mục "${ws.name}" chưa bật quyền ${RIGHT_NAMES[right]}. Người dùng bật ở trang điều khiển, mục Thư mục. Đừng tìm đường vòng.`);
  return ws;
}

const outside = (rel: string, why: string) =>
  new AioError("OUTSIDE_WORKSPACE", `Không nhận đường dẫn "${rel}": ${why}. Chỉ dùng đường dẫn tương đối nằm trong workspace, ví dụ "src/index.ts".`);
const outsideLink = (rel: string) => outside(rel, "trỏ ra ngoài workspace qua liên kết");
const secret = (rel: string) =>
  new AioError("SECRET_FILE", `Không mở được "${rel}": thuộc nhóm file bí mật hoặc người dùng đã giấu, hoặc là tên ngắn kiểu 8.3 không tra được (dùng tên đầy đủ). File bí mật thì tự mở trên máy, đừng dán khoá vào đây.`);

/** The shape Windows gives 8.3 aliases: up to 8 characters ending in ~n, then up to 3 of extension. */
const SHORT_NAME = /^(?=[^.]{1,8}(\.|$))[^. ]*~\d+(\.[^. ]{0,3})?$/;
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

/** Splits a client path into segments, refusing every Windows form that could point elsewhere. */
function parseRel(rel: string): string[] {
  if (/[\x00-\x1f]/.test(rel)) throw outside(rel, "có ký tự điều khiển");
  if (/^[\\/]/.test(rel)) throw outside(rel, "là đường dẫn tuyệt đối hoặc đường dẫn mạng");
  if (rel.includes(":")) throw outside(rel, "có dấu ':' (ổ đĩa hoặc luồng dữ liệu phụ)");
  if (/[<>"|?*]/.test(rel)) throw outside(rel, "có ký tự Windows không cho phép trong tên file");
  const segments = rel.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
  for (const s of segments) {
    if (s === "..") throw outside(rel, "có '..'");
    // Letters that Unicode turns into plain ones but the disk keeps apart: they would match the card of another folder.
    if (/[\u212A\u212B\u2126\u037E\u1FEF]/.test(s)) throw outside(rel, "có ký tự lạ trông giống chữ thường dùng");
    if (/[. ]$/.test(s)) throw outside(rel, "có tên kết thúc bằng dấu chấm hoặc khoảng trắng");
    if (DEVICE.test(s.split(".")[0]!.trimEnd())) throw outside(rel, "có tên thiết bị của Windows (CON, NUL, COM1...)");
  }
  return segments;
}

function secretName(name: string): boolean {
  const n = name.toLowerCase();
  if (n === ".env.example") return false;
  return n.startsWith(".env") || /\.(env|pem|key|pfx|p12)$/.test(n) || /^(id_rsa|id_ed25519|credentials)/.test(n)
    || n.includes("secret") || n === "auth.json" || n === ".npmrc" || n === ".netrc" || n === "_netrc";
}

/** `segments` are relative to the root; the root itself counts for the credential folders. */
function isSecret(root: string, segments: string[]): boolean {
  const all = [...root.split(sep), ...segments].map((s) => s.toLowerCase());
  if (all.some((s) => SECRET_DIRS.includes(s))) return true;
  const git = all.indexOf(".git");
  if (git >= 0 && git < all.length - 1 && /^config(\.worktree)?$/.test(all.at(-1)!)) return true;
  // The bytes AIO keeps for undo: they may come from a folder with a higher label than this one.
  if (all.some((s, i) => s === "changes" && /^chg_[0-9a-f]{10}$/.test(all[i + 1] ?? ""))) return true;
  // Text recognised in pictures, kept by ocr.ts for the same reason.
  if (OCR_FILE.test(all.at(-1) ?? "")) return true;
  return segments.some(secretName);
}

/** `runtime` anywhere, or `khach/*\/ket-noi` from the root, with * for one part. */
function matchesHidden(patterns: string[], segments: string[]): boolean {
  const names = segments.map((s) => s.normalize("NFC").toLowerCase());
  return patterns.some((pattern) => {
    const parts = pattern.split("/");
    return parts.length === 1 ? names.some((n) => matchName(pattern, n))
      : parts.length <= names.length && parts.every((p, i) => matchName(p, names[i]!));
  });
}
/** Names the user hid, in this folder or in another declared folder the path is also in. */
function isHidden(ws: Workspace, root: string, segments: string[]): boolean {
  if (ws.hidden?.length && matchesHidden(ws.hidden, segments)) return true;
  return (ws.fences ?? []).some((f) => {
    const inside = f.hidden.length ? below(f.path, join(root, ...segments)) : null;
    return !!inside && matchesHidden(f.hidden, inside);
  });
}
/** Secret by its nature, or hidden by the user. */
export const closed = (ws: Workspace, root: string, segments: string[]): boolean => isSecret(root, segments) || isHidden(ws, root, segments);

/** A folder locked as reference stays so when it is reached through another declared folder. */
function refuseLocked(ws: Workspace, path: string, whole: boolean): void {
  const at = path.toLowerCase();
  const fence = (ws.fences ?? []).find((f) => f.locked && (within(f.path.toLowerCase(), at) || (whole && within(at, f.path.toLowerCase()))));
  if (fence) throw new AioError("FORBIDDEN", `Không ghi hay chạy lệnh ở đây: chỗ này ${whole ? "chạm tới" : "thuộc"} thư mục "${fence.name}" đang khóa chỉ đọc.`);
}

/**
 * Segments of `real` below `root`, or null when it is not below it. Both come from realpath, which
 * reports names as the disk stores them, so they are compared exactly: JavaScript case folding is not
 * NTFS case folding and can make two different folders look like one.
 */
function below(root: string, real: string): string[] | null {
  const base = root.split(sep);
  if (base.at(-1) === "") base.pop(); // a drive root ends with the separator
  const parts = real.split(sep);
  return base.every((s, i) => parts[i] === s) ? parts.slice(base.length).filter(Boolean) : null;
}

/** Never passes a system message on: it carries absolute paths. */
function fsError(e: unknown, rel: string): AioError {
  if (e instanceof AioError) return e;
  const code = (e as NodeJS.ErrnoException).code ?? "lỗi lạ";
  return code === "ENOENT" || code === "ENOTDIR"
    ? new AioError("NOT_FOUND", `Không thấy "${rel}". Gọi workspace_inspect để xem thư mục.`)
    : new AioError("INVALID", `Không mở được "${rel}" (${code}). Kiểm tra quyền đọc hoặc file đang bị khoá.`);
}

/** Where a path would end up, following links even when what they point at is missing. */
function landing(path: string, depth = 0): { real: string; missing: string[] } {
  try {
    return { real: realpathSync.native(path), missing: [] };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if ((code !== "ENOENT" && code !== "ENOTDIR") || depth > 40) throw e;
  }
  const parent = dirname(path);
  if (parent === path) return { real: path, missing: [] };
  const up = landing(parent, depth + 1);
  const here = join(up.real, basename(path));
  let target: string | undefined;
  try {
    target = readlinkSync(here);
  } catch { /* not a link, or not there at all */ }
  if (target !== undefined) return landing(resolve(up.real, target), depth + 1);
  return { real: here, missing: [...up.missing, basename(path)] };
}

/**
 * The answer for a path that did not resolve. It must be what an existing target would get, or the
 * difference tells whether a secret or an outside file exists.
 */
function unresolved(ws: Workspace, root: string, path: string, rel: string, cause: unknown): AioError {
  let end: { real: string; missing: string[] };
  try {
    end = landing(path);
  } catch (e) {
    return fsError(e, rel);
  }
  const segments = below(root, end.real);
  if (!segments) return outsideLink(rel);
  // A missing 8.3 alias cannot be told from the alias of a secret that exists.
  if (closed(ws, root, segments) || end.missing.some((s) => SHORT_NAME.test(s))) return secret(rel);
  return fsError(cause, rel);
}

/** Turns workspace + relative path into a real path proven to be inside the root and not secret. */
export function locate(ws: Workspace, rel: string): { root: string; real: string; segments: string[] } {
  const asked = parseRel(rel);
  let root: string;
  try {
    root = realpathSync.native(ws.path);
  } catch {
    throw new AioError("NOT_FOUND", `Thư mục của workspace "${ws.name}" không còn trên máy. Sửa workspaces.yaml.`);
  }
  // Checked on the name as typed too, so asking for a missing secret does not reveal that it is missing.
  if (closed(ws, root, asked)) throw secret(rel);
  const path = join(root, ...asked);
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch (e) {
    throw unresolved(ws, root, path, rel, e);
  }
  const segments = below(root, real);
  if (!segments) throw outsideLink(rel);
  // realpath expands 8.3 short names and follows links, so this sees the true names.
  if (closed(ws, root, segments)) throw secret(rel);
  return { root, real, segments };
}

/** The only way file content is read. */
export function readChecked(ws: Workspace, rel: string, maxBytes: number): { data: Buffer; segments: string[] } {
  const first = locate(ws, rel);
  let fd: number | undefined;
  try {
    fd = openSync(first.real, "r");
    const opened = fstatSync(fd, { bigint: true });
    // Check what was opened, not what was checked: a link swapped in between shows up here.
    const again = locate(ws, rel);
    const there = statSync(again.real, { bigint: true });
    if (there.dev !== opened.dev || there.ino !== opened.ino) throw outside(rel, "file bị đổi trong lúc đang mở, thử lại");
    if (!opened.isFile()) throw new AioError("INVALID", `"${rel}" không phải là file. Dùng workspace_inspect để xem thư mục.`);
    // A hard link has no "real path": it could be a second name of a secret or of a file outside the root.
    if (opened.nlink > 1n) throw outside(rel, "file có nhiều liên kết cứng nên không kiểm được nó thật sự nằm ở đâu");
    if (opened.size > BigInt(maxBytes))
      throw new AioError("TOO_LARGE", `"${rel}" lớn hơn ${maxBytes / 1024 / 1024} MB, không đọc được.`);
    return { data: readFileSync(fd), segments: again.segments };
  } catch (e) {
    throw fsError(e, rel);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// ---------- walls for writing and running ----------

/** Names that make another program run code, or obey what the file says. */
const RUNS_OR_OBEYS = /^(\.git|\.claude|\.codex|\.gemini|\.cursor|\.vscode|\.husky|\.mcp\.json|\.cursorrules|claude(\.local)?\.md|agents(\.override)?\.md|gemini\.md)$/i;
const AIO_FOLDERS = ["config", "data", "src", "node_modules", "packs", "tools"];
const CODE_HOME = realFolder(fileURLToPath(new URL("../..", import.meta.url)));

/** Where AIO itself lives: the installed code, and the home of the ledger in use. Lower-cased. */
function aioPlaces(ctx: Ctx): { homes: string[]; data: string | null } {
  const ledger = ctx.db.location();
  const data = ledger ? realFolder(dirname(ledger)) : null;
  return { homes: [CODE_HOME, ...(data ? [dirname(data)] : [])].map((p) => p.toLowerCase()), data: data?.toLowerCase() ?? null };
}
const within = (dir: string, path: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** Files of AIO that decide what it may do, what it remembers or what runs: never written through it. */
function partOfAio(ctx: Ctx, full: string): boolean {
  const path = full.toLowerCase();
  const { homes, data } = aioPlaces(ctx);
  return (data !== null && within(data, path))
    || homes.some((home) => dirname(path) === home || AIO_FOLDERS.some((folder) => within(join(home, folder), path)));
}

/** ERP folders are live systems: no write, command or network right holds there, whatever the settings say. */
function refuseErp(root: string, folder: string): void {
  const reasons = erpReasons([root, folder]);
  if (reasons.length) throw new AioError("FORBIDDEN", `Không ghi hay chạy lệnh ở đây: ${reasons[0]}. Việc trên hệ thống ERP phải làm trực tiếp, không qua AIO.`);
}

/**
 * A folder for a command to run in, or to look at: through the same walls as a read, plus the ERP and
 * AIO walls when the right asked for is more than reading.
 */
export function locateFolder(ctx: Ctx, workspace: string, path: string | undefined, right: Right):
  { ws: Workspace; root: string; real: string; segments: string[] } {
  const ws = findWorkspace(ctx, workspace, right);
  const rel = path ?? "";
  const at = locate(ws, rel);
  let folder: boolean;
  try {
    folder = statSync(at.real).isDirectory();
  } catch (e) {
    throw fsError(e, rel);
  }
  if (!folder) throw new AioError("INVALID", `"${rel}" không phải thư mục. Chọn một thư mục trong workspace.`);
  if (right !== "doc") {
    refuseErp(at.root, at.real);
    refuseLocked(ws, at.real, true);
  }
  if (right === "chay" || right === "mang") {
    const here = at.real.toLowerCase();
    if (aioPlaces(ctx).homes.some((home) => within(home, here) || within(here, home)))
      throw new AioError("FORBIDDEN", "Không chạy lệnh ở đây: thư mục nằm trong, hoặc chứa, thư mục cài AIO. Chọn thư mục dự án khác.");
  }
  return { ws, ...at };
}

/**
 * Where a file is, or would be made: every part that exists is resolved and checked, then the walls
 * for writing are applied to the whole path, both as asked and as the disk names it.
 */
export function locateTarget(ctx: Ctx, ws: Workspace, rel: string): { root: string; full: string; segments: string[]; exists: boolean } {
  const asked = parseRel(rel);
  if (!asked.length) throw new AioError("INVALID", "Hãy ghi đường dẫn của một file trong workspace.");
  let root: string;
  try {
    root = realpathSync.native(ws.path);
  } catch {
    throw new AioError("NOT_FOUND", `Thư mục của workspace "${ws.name}" không còn trên máy. Sửa workspaces.yaml.`);
  }
  if (closed(ws, root, asked)) throw secret(rel);

  let at = root;
  let found = 0;
  try {
    for (; found < asked.length; found++) {
      if (found > 0 && !statSync(at).isDirectory()) throw new AioError("INVALID", `Không tạo được "${rel}": giữa đường dẫn có một file, không phải thư mục.`);
      const next = join(at, asked[found]!);
      if (!lstatSync(next, { throwIfNoEntry: false })) break;
      try {
        at = realpathSync.native(next);
      } catch {
        throw outside(rel, "đi qua một liên kết hỏng");
      }
      const real = below(root, at);
      if (!real) throw outsideLink(rel);
      if (closed(ws, root, real)) throw secret(rel);
    }
  } catch (e) {
    throw fsError(e, rel);
  }
  const missing = asked.slice(found);
  // A new name shaped like an 8.3 alias could be read as another file later.
  if (missing.some((s) => SHORT_NAME.test(s))) throw secret(rel);
  const exists = missing.length === 0;
  if (exists && !statSync(at).isFile()) throw new AioError("INVALID", `"${rel}" là thư mục. Hãy ghi đường dẫn của một file.`);

  const full = join(at, ...missing);
  const segments = [...below(root, at)!, ...missing];
  if (closed(ws, root, segments)) throw secret(rel);
  const guarded = [...root.split(sep), ...segments, ...asked].find((s) => RUNS_OR_OBEYS.test(s));
  if (guarded)
    throw new AioError("FORBIDDEN", `AIO không ghi vào "${guarded}": file ở đó khiến chương trình khác chạy lệnh hoặc làm theo. Người dùng tự sửa trên máy.`);
  if (partOfAio(ctx, full)) throw new AioError("FORBIDDEN", "AIO không ghi vào cấu hình, sổ hay mã của chính nó.");
  refuseErp(root, dirname(full));
  refuseLocked(ws, full, false);
  return { root, full, segments, exists };
}

// ---------- text ----------

export function decode(data: Buffer): { text: string } | { why: string } {
  const binary = { why: "là file nhị phân" };
  const unknown = { why: "mã hoá không hỗ trợ (chỉ đọc UTF-8, hoặc UTF-16 có BOM). Lưu lại file dạng UTF-8" };
  const le = data[0] === 0xff && data[1] === 0xfe;
  const be = data[0] === 0xfe && data[1] === 0xff;
  try {
    if (le || be) {
      const body = Buffer.from(data.subarray(2));
      if (body.length % 2 || (le && data[2] === 0 && data[3] === 0)) return unknown;
      if (be) body.swap16();
      const text = new TextDecoder("utf-16le", { fatal: true }).decode(body);
      return text.includes("\0") ? binary : { text };
    }
    if (data.includes(0)) return binary;
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(data) };
  } catch {
    return unknown;
  }
}

const toLines = (s: string): string[] => (s === "" ? [] : s.split(/(?<=\n)/));

const OFFICE_READERS = { docx: readDocx, xlsx: readXlsx, xls: readXls };
const isOffice = (kind: DocumentKind | null): kind is keyof typeof OFFICE_READERS => kind !== null && kind in OFFICE_READERS;

function readPicture(data: Buffer, path: string, recognise: Recognise | null): Extracted {
  if (!recognise) throw new AioError("INVALID", `Không đọc được "${path}": là ảnh, máy này chưa cài bộ nhận chữ (Tesseract kèm tiếng Việt trong data/tessdata).`);
  const { done, failed } = recognise("image", data, [1]);
  if (failed.length) throw new AioError("INVALID", `Không đọc được "${path}": ảnh hỏng hoặc quá lớn.`);
  const text = done.get(1);
  const notes = text === undefined ? ["chưa kịp nhận chữ trong lần gọi này. Gọi lại để đọc"]
    : text ? ["chữ được nhận từ ảnh: có thể sai dấu, sai số, lệch bảng, nhất là ảnh chụp nghiêng, mờ hoặc chữ viết tay; đối chiếu ảnh gốc trước khi dùng số liệu"]
    : ["không nhận ra chữ nào trong ảnh. Nội dung hình không được mô tả"];
  return { kind: "image", text: text ? `${text}\n` : "", notes, cut: text ? 0 : 1, work: data.length, ...(text === undefined ? { more: true } : {}) };
}

// ---------- reading ----------

/**
 * The `hash` that fileRead would report, through the same walls, without turning the bytes into text:
 * binary and damaged files have one too. For callers that only ask whether a file has changed.
 */
export function fileHash(ctx: Ctx, input: { workspace: string; path: string }): string {
  return sha256(readChecked(findWorkspace(ctx, input.workspace), input.path, MAX_FILE_BYTES).data);
}

export function fileRead(ctx: Ctx, input: { files: ReadRequest[] }): { files: FileText[]; errors?: FileFailure[] } & Coverage {
  if (!input.files.length || input.files.length > MAX_FILES_PER_READ)
    throw new AioError("INVALID", `Mỗi lần đọc từ 1 đến ${MAX_FILES_PER_READ} file. Chia thành nhiều lần gọi.`);

  let budget = MAX_TEXT_BYTES;
  const pdfDeadline = ctx.now() + MAX_PDF_CALL_MS;
  const ledger = ctx.db.location();
  const recognise = recogniser(ledger ? join(dirname(ledger), "ocr") : null, () => pdfDeadline - ctx.now());
  let cut = 0;
  let anyMasked = false;
  const reasons: string[] = [];
  const readOne = (req: ReadRequest): FileText => {
    const ws = findWorkspace(ctx, req.workspace);
    const from = req.from_line ?? 1;
    if (!Number.isInteger(from) || from < 1 || (req.to_line !== undefined && (!Number.isInteger(req.to_line) || req.to_line < from)))
      throw new AioError("INVALID", "from_line và to_line phải là số nguyên từ 1, to_line không nhỏ hơn from_line.");

    const { data, segments } = readChecked(ws, req.path, MAX_FILE_BYTES);
    const path = segments.join("/");
    const deadline = ctx.now() + MAX_DOCUMENT_MS;
    const check = (): void => {
      if (ctx.now() > deadline) throw new AioError("TOO_LARGE", `Không đọc được "${path}": tài liệu quá lớn, xử lý quá ${MAX_DOCUMENT_MS / 1000} giây.`);
    };
    // The names inside a zip meet the same rules as names on the disk.
    const root = realFolder(ws.path);
    const found = openContainer(path, data, req.member, check, (name) => closed(ws, root, [...segments, ...name.split(/[\\/]+/).filter(Boolean)]));

    // Documents come through the same walls as any file; only the step from bytes to text differs.
    const kind = found.listing === undefined ? documentKind(found.name, found.data) : "zip";
    let document: Extracted | undefined;
    if (kind === "zip") document = { kind, text: found.listing!, notes: [], cut: 0, work: data.length };
    else if (kind === "image") document = readPicture(found.data, path, recognise);
    else if (kind === "pdf") {
      const left = Math.min(PDF_TIMEOUT_MS, pdfDeadline - ctx.now());
      if (left < 1000) throw new AioError("TOO_LARGE", `Đã hết thời gian đọc PDF của lần gọi này. Đọc "${path}" riêng.`);
      document = readPdf(found.data, path, left, undefined, recognise);
    } else if (kind) document = OFFICE_READERS[kind](found.data, path, check);
    let source = document?.text;
    if (source === undefined) {
      const decoded = decode(found.data);
      if ("why" in decoded) throw new AioError("INVALID", `Không đọc được "${req.path}": ${decoded.why}.`);
      source = decoded.text;
    }
    reasons.push(...found.notes.map((note) => `${path}: ${note}.`));
    if (document) {
      cut += document.cut;
      reasons.push(...document.notes.map((note) => `${path}: ${note}.`));
    }
    const original = toLines(source);
    const lines = toLines(maskSecrets(source));
    const total = lines.length;
    const want = Math.min(req.to_line ?? total, total);

    let next = from;
    let text = "";
    let masked = false;
    for (; next <= want; next++) {
      const line = lines[next - 1]!;
      const size = Buffer.byteLength(line);
      if (size > budget) break;
      budget -= size;
      text += line;
      masked ||= line !== original[next - 1];
    }
    const out: FileText = { workspace: ws.name, path, hash: sha256(data), total_lines: total, from_line: from, to_line: next - 1, text };
    if (document) out.kind = document.kind;
    if (masked) out.masked = anyMasked = true;
    let resume = next;
    if (next <= want) {
      cut++;
      if (Buffer.byteLength(lines[next - 1]!) > MAX_TEXT_BYTES) {
        reasons.push(`${path}: dòng ${next} dài hơn 200 KB, không trả được theo dòng.`);
        if (next === from) resume = next + 1;
      } else reasons.push(`${path}: đã đủ 200 KB chữ cho một lần gọi, đọc tiếp từ next_line.`);
    }
    if (resume <= total || document?.more) out.next_line = Math.min(resume, total + 1);
    return out;
  };

  const files: FileText[] = [];
  const errors: FileFailure[] = [];
  for (const req of input.files) {
    try {
      files.push(readOne(req));
    } catch (e) {
      // Only a refusal belongs to one file. Anything else is a fault of AIO and must surface as one.
      if (!(e instanceof AioError)) throw e;
      if (input.files.length === 1) throw e;
      errors.push({ ...req, code: e.code, message: e.message });
    }
  }
  if (!files.length) throw new AioError(errors[0]!.code as AioError["code"], [...new Set(errors.map((e) => e.message))].join(" "));
  if (errors.length) {
    cut += errors.length;
    reasons.push(`${errors.length} file không đọc được, lý do từng file ở errors. Các file còn lại đã đọc bình thường.`);
  }
  if (anyMasked) reasons.push(MASKED_NOTE);
  return { files, ...(errors.length ? { errors } : {}), omitted_count: cut, omitted_reason: reasons };
}

// ---------- listing and search ----------

/** Counts what was left out, by reason. Only a cut by a limit suggests narrowing the request. */
function tally() {
  const counts = new Map<string, number>();
  const unknown = new Set<string>();
  const notes: string[] = [];
  let limited = false;
  const add = (reason: string, n: number) => counts.set(reason, (counts.get(reason) ?? 0) + n);
  return {
    /** Left out by rule. */
    skip: (reason: string, n = 1) => void add(reason, n),
    /** Cut by a limit. Without `n` the true number is unknown: it counts as one and says so. */
    cut: (reason: string, n?: number): void => {
      limited = true;
      if (n !== undefined) add(reason, n);
      else {
        unknown.add(reason);
        counts.set(reason, counts.get(reason) ?? 1);
      }
    },
    info: (text: string) => void (notes.includes(text) || notes.push(text)),
    coverage: (): Coverage => ({
      omitted_count: [...counts.values()].reduce((a, b) => a + b, 0),
      omitted_reason: [
        ...[...counts].map(([reason, n]) => (unknown.has(reason) ? `${reason} (chưa biết còn bao nhiêu, tính là 1)` : `${reason}: ${n}`)),
        ...notes,
      ],
      ...(limited ? { next: counts.has(R_TIME) ? "Hết giờ khi quét. Thu hẹp path rồi tìm lại trong từng thư mục."
        : counts.has(R_ENTRIES) || counts.has(R_BYTES) ? "Thu hẹp path hoặc glob rồi tìm lại."
        : "Đã đủ kết quả. Tăng limit hoặc thu hẹp phạm vi để xem thêm." } : {}),
    }),
  };
}
type Tally = ReturnType<typeof tally>;

/** The time and entry limits of one listing or scan. */
function meter(ctx: Ctx, left: Tally) {
  const deadline = ctx.now() + MAX_SCAN_MS;
  let seen = 0;
  const late = (): boolean => {
    if (ctx.now() <= deadline) return false;
    left.cut(R_TIME);
    return true;
  };
  return {
    late,
    /** Counts one directory entry; false when no more may be looked at. */
    take: (): boolean => {
      if (late()) return false;
      if (++seen <= MAX_SCAN_ENTRIES) return true;
      left.cut(R_ENTRIES);
      return false;
    },
    full: (): boolean => seen > MAX_SCAN_ENTRIES,
  };
}
type Meter = ReturnType<typeof meter>;

function kindOf(full: string, e: Dirent): EntryType | null {
  // Cloud placeholders look like links in a directory listing; lstat tells them apart.
  const s = e.isSymbolicLink() ? lstatSync(full) : e;
  return s.isSymbolicLink() ? "lien_ket" : s.isDirectory() ? "thu_muc" : s.isFile() ? "tep" : null;
}

/** Visible children of one directory inside the root. Secret names are counted and dropped. */
function children(ws: Workspace, root: string, segments: string[], left: Tally, limits: Meter, scanning = false): { segments: string[]; type: EntryType }[] {
  const dir = join(root, ...segments);
  const found: Dirent[] = [];
  try {
    // Entry by entry, so a huge directory cannot run past the limits.
    const handle = opendirSync(dir);
    try {
      for (let e = handle.readSync(); e && limits.take(); e = handle.readSync()) found.push(e);
    } finally {
      handle.closeSync();
    }
    // Read first, then confirm the directory is still itself and not a link swapped in.
    if (realpathSync.native(dir) !== dir) throw new Error("moved");
  } catch {
    left.skip(R_UNOPENED);
    return [];
  }
  found.sort((a, b) => (a.name < b.name ? -1 : 1));
  const project = scanning && found.some(e => /^(package\.json|\.git)$/i.test(e.name));
  const visible: { segments: string[]; type: EntryType }[] = [];
  for (const e of found) {
    const next = [...segments, e.name];
    if (closed(ws, root, next)) {
      left.skip(R_SECRET);
      continue;
    }
    if (e.isSymbolicLink() && limits.late()) break;
    let type: EntryType | null;
    try {
      type = kindOf(join(dir, e.name), e);
    } catch {
      type = null;
    }
    if (scanning && type === "thu_muc" && (HEAVY.test(e.name) || /^(build|dist)$/i.test(e.name) || (project && PROJECT_DATA.test(e.name)))) {
      left.skip(`Bỏ qua ${next.join("/")}. Muốn tìm ở đây, chỉ thẳng path vào thư mục này`);
    } else if (type) visible.push({ segments: next, type });
    else left.skip(R_UNOPENED);
  }
  return visible;
}

/** Files below a directory, shallow first. Stops at the time and entry limits. */
function* walk(ws: Workspace, root: string, start: string[], left: Tally, limits: Meter): Generator<string[]> {
  const queue = [start];
  for (let i = 0; i < queue.length && !limits.full(); i++) {
    if (limits.late()) return;
    for (const child of children(ws, root, queue[i]!, left, limits, true)) {
      if (limits.late()) return;
      if (child.type === "lien_ket") left.skip(R_LINK);
      else if (child.type === "tep") yield child.segments;
      else queue.push(child.segments);
    }
  }
}

// Node's matchesGlob backtracks exponentially on some patterns and cannot be interrupted, so the
// small subset we support (* ? ** {a,b}) is matched here in polynomial time.

/** "a.{ts,md}" becomes ["a.ts", "a.md"]. Patterns that multiply are refused. */
function variants(glob: string): string[] {
  const todo = [glob];
  const done: string[] = [];
  for (let p = todo.pop(); p !== undefined; p = todo.pop()) {
    const braces = /\{([^{}]*,[^{}]*)\}/.exec(p);
    if (!braces) done.push(p);
    else for (const choice of braces[1]!.split(",")) todo.push(p.slice(0, braces.index) + choice + p.slice(braces.index + braces[0].length));
    if (todo.length + done.length > MAX_GLOB_VARIANTS)
      throw new AioError("INVALID", `glob có quá nhiều tổ hợp trong {}. Dùng tối đa ${MAX_GLOB_VARIANTS}, hoặc gọi nhiều lần.`);
  }
  return done;
}

/** One file or folder name against a pattern with * and ?. */
function matchName(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    if (pattern[p] === "*") {
      star = p++;
      resume = n;
    } else if (pattern[p] === "?" || pattern[p] === name[n]) {
      p++;
      n++;
    } else if (star >= 0) {
      p = star + 1;
      n = ++resume;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** `parts` is the pattern split on "/"; "**" stands for any number of folders. */
function matchPath(parts: string[], names: string[]): boolean {
  // reach[j]: the parts seen so far can cover exactly the first j names.
  let reach = [true, ...names.map(() => false)];
  for (const part of parts) {
    const first = reach.indexOf(true);
    reach = part === "**"
      ? reach.map((_, j) => first >= 0 && j >= first)
      : reach.map((_, j) => j > 0 && reach[j - 1]! && matchName(part, names[j - 1]!));
  }
  return reach[names.length]!;
}

/** A pattern without "/" matches the file name at any depth; with "/" it matches the path below `path`. */
function globMatcher(glob: string | undefined): (relative: string) => boolean {
  if (!glob) return () => true;
  if (glob.length > MAX_GLOB_CHARS) throw new AioError("INVALID", `glob dài quá ${MAX_GLOB_CHARS} ký tự. Viết ngắn lại.`);
  const patterns = variants(glob.replaceAll("\\", "/").toLowerCase()).map((variant) => {
    const parts = variant.split("/").filter((s) => s !== "" && s !== ".");
    if (parts.at(-1) === "**") parts.push("*"); // "src/**" means what is inside src, not src itself
    return { parts, byName: !variant.includes("/") };
  });
  return (relative) => {
    const names = relative.toLowerCase().split("/");
    return patterns.some(({ parts, byName }) => matchPath(parts, byName ? names.slice(-1) : names));
  };
}

function entry(root: string, segments: string[], type: EntryType): Entry {
  const out: Entry = { path: segments.join("/"), type };
  if (type === "tep") {
    try {
      out.size = lstatSync(join(root, ...segments)).size;
    } catch { /* gone since listing: leave the size unknown */ }
  }
  return out;
}

function excerpt(line: string, at: number): string {
  if (line.length <= MAX_MATCH_CHARS) return line;
  const start = Math.max(0, at - MAX_MATCH_CHARS / 3);
  return `…${line.slice(start, start + MAX_MATCH_CHARS)}…`;
}

const OUT_OF_TIME = Symbol("scan time is up");

/**
 * Searches masked text only, so a query can never be used to guess a hidden value.
 * Known gap: in a OneDrive folder, reading a file that is "online only" downloads it, and Node
 * exposes no file attribute that says which files those are.
 */
function search(ws: Workspace, files: Iterable<string[]>, query: string, limit: number, left: Tally, expired: () => boolean): Match[] {
  // A regular expression, not toLowerCase + indexOf: lower-casing can change the length and move the index.
  const needle = new RegExp(query.normalize("NFC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const matches: Match[] = [];
  let bytes = 0;
  for (const segments of files) {
    if (expired()) break;
    const path = segments.join("/");
    if (/\.pdf$/i.test(path)) {
      left.skip(R_PDF);
      continue;
    }
    if (PICTURE_NAME.test(path)) {
      left.skip(R_PICTURE);
      continue;
    }
    // A document is mostly pictures and compression, so it may be larger than a text file.
    const office = OFFICE_NAME.test(path);
    if (office && segments.at(-1)!.startsWith("~$")) {
      left.skip(R_LOCK);
      continue;
    }
    let data: Buffer;
    try {
      data = readChecked(ws, path, office ? MAX_SCAN_BYTES : MAX_SEARCH_FILE_BYTES).data;
    } catch (e) {
      const code = e instanceof AioError ? e.code : null;
      left.skip(code === "TOO_LARGE" ? (office ? R_DOCUMENT : R_LARGE) : code === "SECRET_FILE" ? R_SECRET : R_UNOPENED);
      continue;
    }
    let source: string;
    let work = data.length;
    try {
      const kind = documentKind(path, data);
      if (isOffice(kind)) {
        const document = OFFICE_READERS[kind](data, path, () => {
          if (expired()) throw OUT_OF_TIME;
        });
        source = document.text;
        work = document.work;
      } else {
        const decoded = decode(data);
        if ("why" in decoded) {
          left.skip(R_UNREADABLE_TEXT);
          continue;
        }
        source = decoded.text;
      }
    } catch (e) {
      if (e === OUT_OF_TIME) break;
      if (!(e instanceof AioError)) throw e;
      left.skip(R_DOCUMENT);
      continue;
    }
    if ((bytes += work) > MAX_SCAN_BYTES) {
      left.cut(R_BYTES);
      break;
    }
    const original = toLines(source);
    for (const [i, raw] of toLines(maskSecrets(source)).entries()) {
      if (i % 256 === 0 && expired()) return matches;
      const line = raw.replace(/\r?\n$/, "").normalize("NFC");
      const hit = needle.exec(line);
      if (!hit) continue;
      const masked = raw !== original[i];
      if (masked) left.info(MASKED_NOTE);
      matches.push({ path, line: i + 1, text: excerpt(line, hit.index), ...(masked ? { masked } : {}) });
      if (matches.length === limit) {
        left.cut(`Đã đủ ${limit} kết quả, dừng tìm`);
        return matches;
      }
    }
  }
  return matches;
}

const modified = (root: string, segments: string[]): number => lstatSync(join(root, ...segments), { throwIfNoEntry: false })?.mtimeMs ?? 0;
const sayTime = (ms: number): string => new Date(ms + 7 * 3600_000).toISOString().slice(0, 16);
function sinceMs(day: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00+07:00`) : NaN;
  if (Number.isNaN(ms)) throw new AioError("INVALID", "since là một ngày, dạng YYYY-MM-DD.");
  return ms;
}

export function workspaceInspect(ctx: Ctx, input: InspectInput): InspectResult {
  const left = tally();
  if (input.workspace === undefined) {
    if (input.path !== undefined || input.glob !== undefined || input.query !== undefined)
      throw new AioError("INVALID", "Thiếu tên workspace. Gọi không tham số để xem danh sách, rồi gọi lại kèm workspace.");
    const visible = ctx.workspaces.filter((w) => canSee(ctx.client, w.label));
    if (visible.length < ctx.workspaces.length) left.skip("workspace có nhãn cao hơn quyền của ứng dụng này", ctx.workspaces.length - visible.length);
    return { workspaces: visible.map((w) => ({
      name: w.name, rights: effectiveRights(w), quyen: rightsLine(w), label: w.label, path: w.path,
      chua: w.chua ?? "chưa mô tả", dung_khi: w.dung_khi ?? null, phan_hanh: w.phan_hanh ?? [],
      ...(w.map ? { skill: w.map.skill } : w.ngan ? { ngan: w.ngan } : {}),
    })), ...left.coverage() };
  }

  const ws = findWorkspace(ctx, input.workspace);
  if (input.query === "" || input.glob === "") throw new AioError("INVALID", "query và glob không được để trống.");
  const max = input.query === undefined ? 1000 : 500;
  const limit = input.limit ?? (input.query === undefined ? 200 : 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw new AioError("INVALID", `limit phải là số nguyên từ 1 đến ${max}.`);

  const rel = input.path ?? "";
  const { root, real, segments } = locate(ws, rel);
  const since = input.since === undefined ? null : sinceMs(input.since);
  // The map comes with the folder itself; below it, only the card that rules there.
  const card = segments.length ? cardAt(ws, segments) : null;
  const about = !segments.length ? { map: pathway(ctx, ws) }
    : ws.mapError ? { card: "Bản đồ đang hỏng, chỉ đọc." }
    : isLocked(ws, real) ? { card: `Chỗ này thuộc thư mục đang khóa chỉ đọc.${card ? " " + cardLine(card) : ""}` }
    : card ? { card: cardLine(card) }
    : { card: `Chỗ này không có thẻ, theo quyền thư mục: ${rightsLine(ws)}.` };
  let isDir: boolean;
  try {
    isDir = statSync(join(root, ...segments)).isDirectory();
  } catch (e) {
    throw fsError(e, rel);
  }

  if (input.query === undefined && input.glob === undefined && since === null) {
    const all = isDir ? children(ws, root, segments, left, meter(ctx, left)) : [{ segments, type: "tep" as const }];
    if (all.length > limit) left.cut(R_LIMIT, all.length - limit);
    return { ...about, entries: all.slice(0, limit).map((c) => entry(root, c.segments, c.type)), ...left.coverage() };
  }

  const matches = globMatcher(input.glob);
  const limits = meter(ctx, left);
  const wanted = function* () {
    const files = isDir ? walk(ws, root, segments, left, limits) : [segments];
    for (const file of files) {
      if (!matches(isDir ? file.slice(segments.length).join("/") : file.at(-1)!)) continue;
      const at = since === null ? 0 : modified(root, file);
      if (since === null || at >= since) yield { file, at };
    }
  };

  // Compare the actual timestamps, including seconds, before limiting or formatting them.
  const files = since === null ? wanted() : [...wanted()].sort((a, b) => b.at - a.at);
  if (input.query !== undefined) {
    function* paths() { for (const { file } of files) yield file; }
    return { ...about, matches: search(ws, paths(), input.query, limit, left, limits.late), ...left.coverage() };
  }

  const entries: Entry[] = [];
  for (const { file, at } of files) {
    if (entries.length === limit) {
      left.cut(`Đã đủ ${limit} kết quả, còn file chưa trả`);
      break;
    }
    entries.push({ ...entry(root, file, "tep"), ...(since === null ? {} : { modified: sayTime(at) }) });
  }
  return { ...about, entries, ...left.coverage() };
}
