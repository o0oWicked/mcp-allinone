// Workspace list: which folders the clients may read, with which rights and label.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { AioError } from "./errors.ts";
import { fold } from "./text.ts";
import { LABELS, PACKS, PLACE_ROLES, RIGHTS, type Compartment, type Label, type Pack, type Right, type Workspace } from "./types.ts";

/** Folders holding credentials of tools and clouds. Nothing below them is ever read. */
export const SECRET_DIRS: readonly string[] = [".ssh", ".aws", ".codex", ".claude", ".gemini"];

const REQUIRED = ["ten", "duong_dan", "quyen", "nhan"];
const KEYS = [...REQUIRED, "chua", "dung_khi", "phan_hanh", "ngan", "chi_doc", "an"];

/** The path as the file system names it, so that a link cannot pass one folder off as another. */
export function realFolder(path: string): string {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

/**
 * Why this real folder may not be a workspace root, a project source or a place to attach AIO, or null when it may. Lower-cased comparisons here
 * can only refuse too much, never too little.
 */
export function badRoot(real: string): string | null {
  if (parsePath(real).root.toLowerCase() === real.toLowerCase()) return "là gốc ổ đĩa";
  const home = realpathSync.native(homedir()).toLowerCase();
  const low = real.toLowerCase();
  if (home === low) return "là chính thư mục người dùng";
  if (home.startsWith(low + sep)) return "chứa cả thư mục người dùng";
  if (low.split(sep).some((s) => SECRET_DIRS.includes(s))) return `nằm trong thư mục bí mật (${SECRET_DIRS.join(", ")})`;
  for (const key of ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) {
    const path = process.env[key]?.trim();
    if (!path) continue;
    const root = realFolder(path);
    if (containsPath(root, real)) return `thuộc thư mục hệ thống ${root}`;
  }
  return null;
}

const ERP_WORDS = ["mcp_projectos", "bravo", "gwr"];
const erpWords = (s: string) => ERP_WORDS.filter((w) => s.toLowerCase().includes(w));

/** Direct sub-folders that look like ERP, under their own name or the one they link to. */
function erpChildren(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((e) =>
      (e.isDirectory() && erpWords(e.name).length) || (e.isSymbolicLink() && erpWords(`${e.name} ${realFolder(join(folder, e.name))}`).length))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** Why these real paths look like the ERP system: by their own name or by a folder directly inside. */
export function erpReasons(paths: string[]): string[] {
  const reasons = erpWords(paths.join(" ")).map((w) => `đường dẫn có "${w}" (giống thư mục ERP)`);
  const inside = [...new Set(paths.flatMap(erpChildren))];
  if (inside.length) reasons.push(`có thư mục con giống ERP: ${inside.slice(0, 3).join(", ")}`);
  return reasons;
}

/**
 * An ERP-looking folder up to four levels below, or null. Asked before a command may run, because a
 * command can write anywhere under its folder. Large generated folders are not walked.
 */
export function erpBelow(folder: string): string | null {
  let level = [folder];
  let left = 20_000;
  for (let depth = 0; depth < 4 && level.length; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      const found = erpChildren(dir)[0];
      if (found) return relative(folder, join(dir, found)).replaceAll(sep, "/");
      try {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (--left < 0) return null;
          if (e.isDirectory() && !HEAVY.test(e.name)) next.push(join(dir, e.name));
        }
      } catch { /* not readable, so a command cannot use it either */ }
    }
    level = next;
  }
  return null;
}
/** Installed or generated folders: no source, often tens of thousands of files. */
export const HEAVY = /^(node_modules|__pycache__|\.(git|cache|venv|wrangler|gitnexus|next|turbo|mypy_cache|pytest_cache|ruff_cache))$/i;

/** For ranking only. Never use a lexical comparison to grant access. */
export function containsPath(root: string, path: string): boolean {
  if (!isAbsolute(path)) return false;
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

/** Check each existing prefix, including a junction followed by a missing child.
 * Recheck when suggesting paths because links can change after configuration loads. */
export function compartmentState(root: string, path: string): "ok" | "missing" | "unsafe" | "unknown" {
  const parts = path.split(/[\\/]+/).filter(s => s && s !== ".");
  if (!parts.length || /^[\\/]/.test(path) || /[:<>"|?*\x00-\x1f]/.test(path) ||
      parts.some(s => /[. ]$/.test(s) || SECRET_DIRS.includes(s.toLowerCase()))) return "unsafe";
  let current = root;
  try {
    for (const part of parts) {
      current = join(current, part);
      const entry = lstatSync(current, { throwIfNoEntry: false });
      if (!entry) return "missing";
      if (entry.isSymbolicLink()) {
        try { current = realpathSync.native(current); } catch { return "unsafe"; }
        if (!current.startsWith(root + sep) || current.split(sep).some(s => SECRET_DIRS.includes(s.toLowerCase())))
          return "unsafe";
      }
    }
    return "ok";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOTDIR" ? "missing" : "unknown";
  }
}

function addMap(ws: Workspace, o: Record<string, unknown>, bad: (why: string) => AioError) {
  function line(value: unknown, field: string) {
    if (typeof value !== "string" || !value.trim() || /[\r\n\u0085\u2028\u2029]/u.test(value))
      throw bad(`${field} phải là một dòng chữ không trống`);
    return value.trim();
  }
  if (o.chua !== undefined) ws.chua = line(o.chua, "chua");
  if (o.dung_khi !== undefined) ws.dung_khi = line(o.dung_khi, "dung_khi");
  if (o.phan_hanh !== undefined) {
    if (!Array.isArray(o.phan_hanh) || !o.phan_hanh.every(p => PACKS.includes(p)))
      throw bad(`phan_hanh phải là danh sách mã gói trong ${PACKS.join(", ")}`);
    ws.phan_hanh = o.phan_hanh as Pack[];
  }
  if (o.ngan === undefined) return;
  if (!Array.isArray(o.ngan)) throw bad("ngan phải là danh sách");
  ws.ngan = o.ngan.map((item, i): Compartment => {
    const field = `ngan số ${i + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw bad(`${field} phải là một khối`);
    const extra = Object.keys(item).filter(k => !["duong_dan", "chua", "dung_khi", "vai_tro"].includes(k));
    if (extra.length) throw bad(`${field} có khoá lạ ${extra.join(", ")}`);
    const path = line(item.duong_dan, field + ".duong_dan");
    if (compartmentState(ws.path, path) === "unsafe")
      throw bad(`${field}.duong_dan phải nằm trong workspace, dùng đường dẫn tương đối, không có '..'`);
    if (!PLACE_ROLES.includes(item.vai_tro)) throw bad(`${field}.vai_tro phải thuộc ${PLACE_ROLES.join(", ")}`);
    const part: Compartment = { duong_dan: path, chua: line(item.chua, field + ".chua"), vai_tro: item.vai_tro };
    if (item.dung_khi !== undefined) part.dung_khi = line(item.dung_khi, field + ".dung_khi");
    return part;
  });
}

function toWorkspace(raw: unknown, index: number, seen: Set<string>): Workspace {
  const given = (raw as { ten?: unknown } | null)?.ten;
  const entry = typeof given === "string" && given.trim() ? `"${given.trim()}"` : `số ${index + 1}`;
  const bad = (why: string) => new AioError("INVALID", `workspaces.yaml, mục ${entry}: ${why}. Sửa file rồi chạy lại.`);

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad(`phải là một khối có ${REQUIRED.join(", ")}`);
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !KEYS.includes(k));
  if (unknown.length) throw bad(`khoá lạ ${unknown.join(", ")} (chỉ nhận ${KEYS.join(", ")})`);
  const missing = REQUIRED.filter((k) => o[k] === undefined || o[k] === null);
  if (missing.length) throw bad(`thiếu ${missing.join(", ")}`);

  const { ten, duong_dan, quyen, nhan } = o;
  if (typeof ten !== "string" || !ten.trim()) throw bad("ten phải là chữ, không để trống");
  if (seen.has(fold(ten))) throw bad("tên trùng với một mục khác (không phân biệt hoa thường và dấu)");
  seen.add(fold(ten));
  if (!Array.isArray(quyen) || !quyen.length || !quyen.every((q) => RIGHTS.includes(q as Right)) || new Set(quyen).size !== quyen.length)
    throw bad(`quyen phải là danh sách từ ${RIGHTS.join(", ")}, ví dụ [doc]`);
  if (!quyen.includes("doc")) throw bad("quyen phải có doc: sửa hay chạy lệnh đều cần đọc được");
  if (quyen.includes("mang") && !quyen.includes("chay")) throw bad("quyền mang chỉ có nghĩa khi có chay");
  if (!LABELS.includes(nhan as Label)) throw bad(`nhan phải là một trong ${LABELS.join(", ")}`);
  if (typeof duong_dan !== "string" || !/^[A-Za-z]:[\\/]/.test(duong_dan))
    throw bad("duong_dan phải là đường dẫn đầy đủ trên ổ đĩa của máy này, ví dụ C:\\ViDu\\TaiLieu (không nhận đường dẫn mạng)");

  const notThere = () => bad(`không thấy thư mục ${duong_dan}`);
  let real: string;
  try {
    real = realpathSync.native(duong_dan);
  } catch {
    throw notThere();
  }
  // A link or a mapped drive can hide a network share behind a local-looking path. Checked before
  // anything else touches it.
  if (!/^[A-Za-z]:\\/.test(real))
    throw bad(`thư mục ${duong_dan} thật ra trỏ tới đường dẫn mạng (hoặc ổ không có chữ cái); chỉ nhận thư mục trên ổ đĩa của máy`);
  let isDirectory = false;
  try {
    isDirectory = statSync(real).isDirectory();
  } catch { /* reported below */ }
  if (!isDirectory) throw notThere();
  const why = badRoot(real);
  if (why) throw bad(`thư mục ${duong_dan} ${why}; chọn một thư mục dự án cụ thể`);

  const ws: Workspace = { name: ten.trim(), path: real, rights: quyen as Workspace["rights"], label: nhan as Label };
  if (o.chi_doc !== undefined && typeof o.chi_doc !== "boolean") throw bad("chi_doc phải là true hoặc false");
  // The lock wins over the rights, and an ERP folder is locked whatever the file says.
  if (o.chi_doc || erpReasons([real]).length) {
    ws.locked = true;
    ws.rights = ["doc"];
  }
  if (o.an !== undefined) {
    if (!Array.isArray(o.an) || !o.an.every((p) => typeof p === "string" && p.trim() && !/[:<>"|?\x00-\x1f]|(^|[\\/])\.\.?([\\/]|$)|^[\\/]/.test(p)))
      throw bad("an phải là danh sách tên hoặc đường dẫn tương đối cần giấu, ví dụ [runtime, khach/*/ket-noi]");
    ws.hidden = o.an.map((p: string) => p.trim().replace(/[\\/]+/g, "/").replace(/\/$/, "").normalize("NFC").toLowerCase());
  }
  addMap(ws, o, bad);
  return ws;
}

/** Checks the text of a workspace list. Creates and changes nothing. */
export function parseWorkspaces(text: string): Workspace[] {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new AioError("INVALID", `workspaces.yaml sai cú pháp YAML: ${(e as Error).message.split("\n")[0]}. Sửa file rồi chạy lại.`);
  }
  if (doc === null || doc === undefined) return [];
  if (!Array.isArray(doc)) throw new AioError("INVALID", `workspaces.yaml phải là một danh sách, mỗi mục có ${REQUIRED.join(", ")}.`);
  const seen = new Set<string>();
  return fenced(doc.map((raw, i) => toWorkspace(raw, i, seen)));
}

/** A folder declared a second time, through its parent or a child, keeps its lock, its hidden names and its label. */
function fenced(workspaces: Workspace[]): Workspace[] {
  const under = (a: Workspace, b: Workspace) => `${a.path.toLowerCase()}${sep}`.startsWith(`${b.path.toLowerCase()}${sep}`);
  const given = new Map(workspaces.map((w) => [w, w.label]));
  for (const ws of workspaces) {
    const near = workspaces.filter((o) => o !== ws && (under(o, ws) || under(ws, o)));
    for (const o of near) if (LABELS.indexOf(given.get(o)!) > LABELS.indexOf(ws.label)) ws.label = given.get(o)!;
    const fences = near.filter((o) => o.locked || o.hidden?.length)
      .map((o) => ({ name: o.name, path: o.path, locked: !!o.locked, hidden: o.hidden ?? [] }));
    if (fences.length) ws.fences = fences;
  }
  return workspaces;
}

/** Reads the workspace list. A missing file means no workspaces; anything else wrong is an error. */
export function loadWorkspaces(yamlPath: string): Workspace[] {
  let text: string;
  try {
    text = readFileSync(yamlPath, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new AioError("INVALID", `Không đọc được ${yamlPath}. Kiểm tra quyền đọc file.`);
  }
  return parseWorkspaces(text);
}
