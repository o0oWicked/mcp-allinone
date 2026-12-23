// Text of .docx and .xlsx files: a small zip reader and XML tokenizer, both linear and bounded.
// Nothing is written, nothing external is followed. `check` is called often and throws when the
// caller has no more time.
import { inflateRawSync } from "node:zlib";
import { AioError } from "../core/errors.ts";

export type DocumentKind = "docx" | "xlsx" | "xls" | "pdf" | "image" | "zip";
export interface Extracted {
  kind: DocumentKind;
  text: string;
  /** What the text does not contain, or shows differently from the program that made the file. */
  notes: string[];
  /** Parts left out because of a limit. */
  cut: number;
  /** Reading the file again continues where this text ends. */
  more?: boolean;
  /** Bytes actually processed, for the caller's scan budget. */
  work: number;
}
export type Check = () => void;

const MAX_ENTRIES = 5000;
const MAX_INFLATED = 64 * 1024 * 1024;
const MAX_RATIO = 200;
/** Parts up to this size are always fine; beyond it the compression ratio is checked too. */
const RATIO_FLOOR = 8 * 1024 * 1024;
export const MAX_CELLS = 300_000;
export const MAX_CHARS = 4 * 1024 * 1024;
const MAX_GAP = 20;
// The size of an Excel sheet and the widest Word table. A number from a file never drives a loop unchecked.
const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;
const MAX_SPAN = 63;

export const invalid = (path: string, why: string) => new AioError("INVALID", `Không đọc được "${path}": ${why}.`);
const tooLarge = (path: string, why: string) => new AioError("TOO_LARGE", `Không đọc được "${path}": ${why}.`);
export const damaged = (path: string) => invalid(path, "file hỏng hoặc không đúng cấu trúc. Mở bằng Word/Excel rồi lưu lại");

// ---------- what is this file ----------

const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const FAMILY: Record<string, { kind: DocumentKind; name: string }> = {
  docx: { kind: "docx", name: "Word" }, docm: { kind: "docx", name: "Word" },
  xlsx: { kind: "xlsx", name: "Excel" }, xlsm: { kind: "xlsx", name: "Excel" },
};

const PICTURES: Record<string, string> = { jpg: "\xff\xd8\xff", jpeg: "\xff\xd8\xff", png: "\x89PNG", bmp: "BM", webp: "RIFF" };
const isPicture = (ext: string, data: Buffer): boolean => PICTURES[ext] !== undefined && data.toString("latin1", 0, PICTURES[ext].length) === PICTURES[ext];

/**
 * Which reader a file needs, decided by extension and content together. Null means "treat as plain
 * text". Throws for a file that claims to be a document and is not, and for formats we do not read.
 */
export function documentKind(path: string, data: Buffer): DocumentKind | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  const zip = data.length >= 4 && data.readUInt32LE(0) === 0x04034b50;
  const ole = data.subarray(0, 8).equals(OLE);
  const rtf = data.toString("latin1", 0, 5) === "{\\rtf";

  const family = FAMILY[ext];
  if (family) {
    if (zip) return family.kind;
    if (name.startsWith("~$")) throw invalid(path, `là file tạm do ${family.name} tạo khi đang mở tài liệu, không có nội dung`);
    if (ole && data.includes(Buffer.from("EncryptedPackage", "utf16le")))
      throw invalid(path, "file được đặt mật khẩu. Bỏ mật khẩu rồi lưu lại");
    if (ole && family.kind === "xlsx") return "xls";
    if (ole) throw invalid(path, `bên trong là định dạng ${family.name} cũ. Mở rồi lưu lại thành .${family.kind}`);
    throw invalid(path, `đuôi .${ext} nhưng bên trong không phải file ${family.name} (hỏng hoặc bị đổi đuôi)`);
  }
  if (ext === "pdf") {
    if (data.subarray(0, 1024).includes("%PDF-")) return "pdf";
    throw invalid(path, "đuôi .pdf nhưng bên trong không phải PDF (hỏng hoặc bị đổi đuôi)");
  }
  // Exports often give HTML or CSV an old Office extension: those stay readable as text.
  if (ext === "doc" && (ole || zip || rtf)) throw invalid(path, "định dạng Word cũ (.doc). Mở rồi lưu lại thành .docx");
  if (ext === "xls" && ole) {
    if (data.includes(Buffer.from("EncryptedPackage", "utf16le"))) throw invalid(path, "file được đặt mật khẩu. Bỏ mật khẩu rồi lưu lại");
    return "xls";
  }
  if ((ext === "ppt" || ext === "pptx") && (ole || zip)) throw invalid(path, `định dạng PowerPoint (.${ext}) chưa đọc được. Xuất thành .pdf rồi đọc`);
  if (ext === "rar" && data.toString("latin1", 0, 4) === "Rar!") throw invalid(path, "gói nén .rar chưa mở được. Giải nén ra thư mục, hoặc nén lại thành .zip");
  if (isPicture(ext, data)) return "image";
  if (ext === "rtf" && rtf) throw invalid(path, "định dạng RTF (.rtf) chưa đọc được. Mở rồi lưu lại thành .docx");
  return null;
}

// ---------- zip ----------

interface ZipEntry { flags: number; method: number; size: number; offset: number }

/** Reads members of a zip held in memory. The total inflated size is capped over all reads. */
export function openZip(data: Buffer, path: string, check: Check) {
  let end = -1;
  for (let i = data.length - 22; i >= 0 && i >= data.length - 65_557; i--)
    if (data.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) throw damaged(path);
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) throw tooLarge(path, "file nén quá lớn (zip64)");
  if (count > MAX_ENTRIES) throw tooLarge(path, `bên trong có quá ${MAX_ENTRIES} thành phần`);

  const entries = new Map<string, ZipEntry>();
  for (let i = 0; i < count; i++) {
    check();
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) throw damaged(path);
    const nameLength = data.readUInt16LE(at + 28);
    const entry = { flags: data.readUInt16LE(at + 8), method: data.readUInt16LE(at + 10), size: data.readUInt32LE(at + 20), offset: data.readUInt32LE(at + 42) };
    if (entry.size === 0xffffffff || entry.offset === 0xffffffff) throw tooLarge(path, "file nén quá lớn (zip64)");
    entries.set(data.toString("utf8", at + 46, at + 46 + nameLength), entry);
    at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }

  let inflated = 0;
  const read = (name: string): Buffer | null => {
    check();
    const e = entries.get(name);
    if (!e) return null;
    if (e.flags & 1) throw invalid(path, "file được đặt mật khẩu. Bỏ mật khẩu rồi lưu lại");
    if (e.offset + 30 > data.length || data.readUInt32LE(e.offset) !== 0x04034b50) throw damaged(path);
    const start = e.offset + 30 + data.readUInt16LE(e.offset + 26) + data.readUInt16LE(e.offset + 28);
    if (start + e.size > data.length) throw damaged(path);
    const packed = data.subarray(start, start + e.size);
    const bomb = () => tooLarge(path, `nội dung giải nén quá lớn (hơn ${MAX_INFLATED / 1024 / 1024} MB hoặc nén bất thường). Tách file nhỏ hơn (bớt trang tính, hình) rồi đọc lại`);
    // The limit is given to zlib, so a bomb stops while inflating. Declared sizes are not trusted.
    const limit = Math.min(MAX_INFLATED - inflated, Math.max(RATIO_FLOOR, e.size * MAX_RATIO));
    let out: Buffer;
    if (e.method === 0) out = packed;
    else if (e.method === 8) {
      try {
        out = inflateRawSync(packed, { maxOutputLength: Math.max(1, limit) });
      } catch (x) {
        throw (x as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? bomb() : damaged(path);
      }
    } else throw damaged(path);
    if (out.length > limit) throw bomb();
    inflated += out.length;
    return out;
  };
  const xml = (name: string): string | null => {
    const bytes = read(name);
    if (!bytes) return null;
    return new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-8").decode(bytes);
  };
  return { names: [...entries.keys()], read, xml, inflated: () => inflated };
}
type Zip = ReturnType<typeof openZip>;

// ---------- xml ----------

/** `from` and `to` are where the tag starts and ends, for callers that splice the text. */
interface Handlers {
  open: (name: string, attributes: string, from: number, to: number) => void;
  close?: (name: string, from: number, to: number) => void;
  text?: (raw: string) => void;
}

// Alternatives start with different characters, so a tag is matched without backtracking.
const TAG = /<(\/?)([^\s/>"'=<]+)([^>"'<]*(?:(?:"[^"]*"|'[^']*')[^>"'<]*)*)>/y;
/** The look-behind lets a match start only where a name starts, which keeps this linear. */
const ATTRIBUTE = /(?<![\w:.-])([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITY = /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g;
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const unescape = (s: string): string =>
  s.includes("&")
    ? s.replace(ENTITY, (whole, name: string) => {
        if (name[0] !== "#") return NAMED[name]!;
        const code = name[1] === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
        return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      })
    : s;

const local = (name: string): string => name.slice(name.indexOf(":") + 1);

/** Attributes keyed by local name. */
export function attributes(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(ATTRIBUTE)) out[local(m[1]!)] = unescape(m[2] ?? m[3]!);
  return out;
}

/** Walks a document once. A DTD is refused, so no entity can be defined or fetched. */
export function parseXml(xml: string, path: string, check: Check, on: Handlers): void {
  let at = 0;
  let tokens = 0;
  const after = (end: string, from: number): number => {
    const found = xml.indexOf(end, from);
    if (found < 0) throw damaged(path);
    return found + end.length;
  };
  while (at < xml.length) {
    const lt = xml.indexOf("<", at);
    if (lt < 0) break;
    if (lt > at) on.text?.(xml.slice(at, lt));
    if ((++tokens & 1023) === 0) check();
    if (xml.startsWith("<!--", lt)) at = after("-->", lt);
    else if (xml.startsWith("<![CDATA[", lt)) {
      at = after("]]>", lt);
      on.text?.(xml.slice(lt + 9, at - 3).replaceAll("&", "&amp;"));
    } else if (xml.startsWith("<?", lt)) at = after("?>", lt);
    else if (xml.startsWith("<!", lt)) throw invalid(path, "file có khai báo DTD, không phải tài liệu Office bình thường");
    else {
      TAG.lastIndex = lt;
      const tag = TAG.exec(xml);
      if (!tag) throw damaged(path);
      at = TAG.lastIndex;
      const name = local(tag[2]!);
      if (tag[1]) on.close?.(name, lt, at);
      else {
        on.open(name, tag[3]!, lt, at);
        if (tag[3]!.endsWith("/")) on.close?.(name, lt, at);
      }
    }
  }
}

// ---------- docx ----------

interface Style { name?: string; basedOn?: string; outline?: number; numbered?: boolean; level?: number }
interface Paragraph { text: string; style?: string; numId?: string; level?: number; outline?: number; markDeleted?: boolean }

function docxStyles(zip: Zip, path: string, check: Check): Map<string, Style> {
  const styles = new Map<string, Style>();
  let style: Style | undefined;
  parseXml(zip.xml("word/styles.xml") ?? "", path, check, {
    open(name, raw) {
      if (name === "style") styles.set(attributes(raw)["styleId"] ?? "", (style = {}));
      else if (!style) return;
      else if (name === "name") style.name = attributes(raw)["val"]?.toLowerCase();
      else if (name === "basedOn") style.basedOn = attributes(raw)["val"];
      else if (name === "outlineLvl") style.outline = Number(attributes(raw)["val"]);
      else if (name === "numId") style.numbered = attributes(raw)["val"] !== "0";
      else if (name === "ilvl") style.level = Number(attributes(raw)["val"]);
    },
    close(name) {
      if (name === "style") style = undefined;
    },
  });
  return styles;
}

/** Outline levels 0 to 8 are headings; anything else is body text. */
const headingLevel = (outline: number | undefined): number => (outline !== undefined && outline >= 0 && outline < 9 ? Math.trunc(outline) + 1 : 0);

/** A column count from a table, kept within what a table can have. */
const columns = (value: string | undefined): number => Math.min(Math.max(Math.trunc(Number(value)) || 0, 0), MAX_SPAN);

/** "## Title", "  - item" or the text as it is, following the style and the ones it is based on. */
function formatParagraph(p: Paragraph, styles: Map<string, Style>, seen: Set<string>): string {
  const text = p.text.trim();
  if (!text) return "";
  let heading = headingLevel(p.outline);
  let numbered = p.numId === undefined ? undefined : p.numId !== "0";
  let level = p.level;
  let id = p.style;
  for (let depth = 0; id !== undefined && depth < 10; depth++) {
    const style = styles.get(id);
    if (!style) break;
    const named = /^heading ([1-9])$/.exec(style.name ?? "");
    if (!heading) heading = named ? Number(named[1]) : style.name === "title" ? 1 : headingLevel(style.outline);
    numbered ??= style.numbered;
    level ??= style.level;
    id = style.basedOn;
  }
  if (numbered) seen.add("numbered");
  if (heading) return `${"#".repeat(Math.min(heading, 6))} ${text}`;
  return numbered ? `${"  ".repeat(Math.min(Math.max(level ?? 0, 0), 8))}- ${text}` : text;
}

/** Subtrees that are not part of the accepted text: removed text, old formatting, duplicate fallbacks. */
const dropped = (name: string): boolean => name === "del" || name === "moveFrom" || name === "Fallback" || name.endsWith("Change");

/**
 * Lines of one part (body, header, footnotes...). `notes` collects footnotes by id when the part has
 * them; `seen` records what was met that the reader should be told about.
 */
function docxLines(xml: string, path: string, check: Check, styles: Map<string, Style>, seen: Set<string>): string[] {
  const sinks: string[][] = [[]];
  const elements: string[] = [];
  const paragraphs: Paragraph[] = [];
  const rows: { cells: string[]; deleted: boolean; span: number }[] = [];
  let skipping = 0;
  let inText = false;
  /** A paragraph whose mark was deleted: it joins the next one. */
  let held: Paragraph | undefined;
  let size = 0;
  let note: { id: string; separator: boolean } | undefined;
  const emit = (p: Paragraph): void => {
    const line = formatParagraph(p, styles, seen);
    if (line) sinks.at(-1)!.push(line);
  };
  /** Nothing to join before a cell, note, table or text box ends: the held text stays where it is. */
  const settle = (): void => {
    if (held) emit(held);
    held = undefined;
  };
  /** Empty columns, so that what follows a merged cell stays under its own heading. */
  const pad = (row: { cells: string[] }, n: number): void => {
    for (; n > 0 && row.cells.length < MAX_SPAN; n--) row.cells.push("");
  };
  const add = (s: string): void => {
    const p = paragraphs.at(-1);
    if (p && (size += s.length) <= MAX_CHARS) p.text += s;
  };
  parseXml(xml, path, check, {
    open(name, raw) {
      if (skipping) return void skipping++;
      const parent = elements.at(-1);
      if (dropped(name)) {
        skipping = 1;
        if (name === "del" || name === "moveFrom") {
          seen.add("changes");
          // A deletion mark on the row or on the paragraph mark itself, not on some text.
          if (parent === "trPr" && rows.length) rows.at(-1)!.deleted = true;
          if (parent === "rPr" && elements.at(-2) === "pPr" && paragraphs.length) paragraphs.at(-1)!.markDeleted = true;
        }
        return;
      }
      elements.push(name);
      const p = paragraphs.at(-1);
      if (name === "p") {
        paragraphs.push({ text: held?.text ?? "" });
        held = undefined;
      } else if (name === "t") inText = true;
      else if (name === "tab" && parent === "r") add("\t");
      else if ((name === "br" || name === "cr") && parent === "r") add("\n");
      else if (name === "noBreakHyphen") add("-");
      else if (name === "pStyle" && p && parent === "pPr") p.style = attributes(raw)["val"];
      else if (name === "numId" && p && parent === "numPr") p.numId = attributes(raw)["val"];
      else if (name === "ilvl" && p && parent === "numPr") p.level = Number(attributes(raw)["val"]);
      else if (name === "outlineLvl" && p && parent === "pPr") p.outline = Number(attributes(raw)["val"]);
      else if (name === "footnoteReference") add(`[^${attributes(raw)["id"]}]`);
      else if (name === "endnoteReference") add(`[^c${attributes(raw)["id"]}]`);
      else if (name === "tbl") settle();
      else if (name === "tr") rows.push({ cells: [], deleted: false, span: 1 });
      else if (name === "tc") sinks.push([]);
      else if (name === "gridSpan" && parent === "tcPr" && rows.length) rows.at(-1)!.span = columns(attributes(raw)["val"]);
      else if (name === "gridBefore" && parent === "trPr" && rows.length) pad(rows.at(-1)!, columns(attributes(raw)["val"]));
      else if (name === "ins" || name === "moveTo") seen.add("changes");
      else if (name === "vanish") seen.add("hidden");
      else if (name === "drawing" || name === "pict" || name === "object") seen.add("images");
      else if (name === "footnote" || name === "endnote") {
        const a = attributes(raw);
        note = { id: (name === "endnote" ? "c" : "") + a["id"], separator: a["type"] !== undefined && a["type"] !== "normal" };
        sinks.push([]);
      }
    },
    close(name) {
      if (skipping) return void skipping--;
      elements.pop();
      if (name === "t") inText = false;
      else if (name === "p") {
        const p = paragraphs.pop();
        if (!p) return;
        // A deleted paragraph mark joins the paragraph with the next one once changes are accepted.
        if (p.markDeleted) held = p;
        else emit(p);
      } else if (name === "tc") {
        settle();
        const cell = sinks.pop()!.join(" ").replaceAll("\n", " ");
        const row = rows.at(-1);
        if (!row) return;
        row.cells.push(cell);
        pad(row, row.span - 1);
        row.span = 1;
      } else if (name === "txbxContent") settle();
      else if (name === "tr") {
        const row = rows.pop();
        if (row && !row.deleted && row.cells.some(Boolean)) sinks.at(-1)!.push(row.cells.join(" | "));
      } else if ((name === "footnote" || name === "endnote") && note) {
        settle();
        const lines = sinks.pop()!;
        if (!note.separator && lines.length) sinks.at(-1)!.push(`[^${note.id}]: ${lines.join(" ")}`);
        note = undefined;
      }
    },
    text(raw) {
      if (inText && !skipping) add(unescape(raw));
    },
  });
  settle();
  if (size > MAX_CHARS) seen.add("cut");
  return sinks[0]!;
}

export function readDocx(data: Buffer, path: string, check: Check): Extracted {
  const zip = openZip(data, path, check);
  const body = zip.xml("word/document.xml");
  if (body === null) throw invalid(path, "không phải file Word: thiếu phần nội dung");
  const styles = docxStyles(zip, path, check);
  const seen = new Set<string>();
  const linesOf = (source: string) => docxLines(source, path, check, styles, seen);
  const part = (name: string) => linesOf(zip.xml(name) ?? "");
  /** Headers and footers repeat across sections and page types: each distinct line once. */
  const repeated = (pattern: RegExp, mark: string) =>
    [...new Set(zip.names.filter((n) => pattern.test(n)).sort().flatMap(part))].map((line) => `${mark} ${line}`);

  const lines = [
    ...repeated(/^word\/header\d*\.xml$/, "[Đầu trang]"),
    ...linesOf(body),
    ...part("word/footnotes.xml"),
    ...part("word/endnotes.xml"),
    ...repeated(/^word\/footer\d*\.xml$/, "[Chân trang]"),
  ];

  const notes: string[] = [];
  if (seen.has("images") || zip.names.some((n) => n.startsWith("word/media/"))) notes.push("hình ảnh và chữ nằm trong hình không có");
  if (zip.names.some((n) => /^word\/(charts|diagrams)\//.test(n))) notes.push("biểu đồ và SmartArt không có");
  if (zip.names.includes("word/comments.xml")) notes.push("bình luận không có");
  if (seen.has("changes")) notes.push("đang theo dõi thay đổi: lấy bản như đã chấp nhận hết (giữ phần chèn, bỏ phần xoá)");
  if (seen.has("numbered")) notes.push("số thứ tự tự động của danh sách (1., a), Điều 1...) không được tính, thay bằng '-'");
  if (seen.has("hidden")) notes.push("chữ đặt ẩn vẫn được lấy");
  if (seen.has("cut")) notes.push("tài liệu quá dài, phần sau không lấy");
  return { kind: "docx", text: lines.map((l) => `${l}\n`).join(""), notes, cut: seen.has("cut") ? 1 : 0, work: zip.inflated() };
}

// ---------- xlsx ----------

/** Dates and times built into Excel; other ids are dates only if their own format code says so. */
const BUILTIN_DATES = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
export type NumberFormat = "date" | "elapsed" | "number";

export function formatOf(id: number, code: string | undefined): NumberFormat {
  if (code === undefined) return id === 46 ? "elapsed" : BUILTIN_DATES.has(id) ? "date" : "number";
  // Quoted and escaped characters and [colour] or [$locale] blocks are not date letters.
  const bare = code.slice(0, 300).replace(/"[^"]*"|\\.|[_*]./g, "").replace(/\[(?!(h+|m+|s+)\])[^\]]*\]/gi, "").split(";")[0]!;
  if (/\[(h+|m+|s+)\]/i.test(bare)) return "elapsed";
  return /[ymdhs]/i.test(bare) ? "date" : "number";
}

const two = (n: number): string => String(n).padStart(2, "0");

/** Excel serial number to "YYYY-MM-DD", "YYYY-MM-DD HH:MM", "HH:MM" or elapsed hours. Null if out of range. */
export function dateText(serial: number, format: NumberFormat, from1904: boolean): string | null {
  if (!(serial >= 0 && serial < 2_958_466)) return null;
  const total = Math.round(serial * 86_400);
  const days = Math.floor(total / 86_400);
  const seconds = total % 86_400;
  const clock = (hours: number) => `${two(hours)}:${two(Math.floor(seconds / 60) % 60)}${seconds % 60 ? `:${two(seconds % 60)}` : ""}`;
  if (format === "elapsed") return clock(days * 24 + Math.floor(seconds / 3600));
  if (days === 0) return clock(Math.floor(seconds / 3600));
  // The 1900 system counts a 29/02/1900 that never existed.
  if (!from1904 && days === 60) return "1900-02-29";
  const epoch = from1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days < 60 ? 31 : 30);
  const day = new Date(epoch + days * 86_400_000).toISOString().slice(0, 10);
  return seconds ? `${day} ${clock(Math.floor(seconds / 3600))}` : day;
}

function sharedStrings(zip: Zip, path: string, check: Check): string[] {
  const strings: string[] = [];
  let current = "";
  let inText = false;
  let phonetic = false;
  parseXml(zip.xml("xl/sharedStrings.xml") ?? "", path, check, {
    open(name) {
      if (name === "si") current = "";
      else if (name === "rPh") phonetic = true;
      else if (name === "t") inText = !phonetic;
    },
    close(name) {
      if (name === "si") strings.push(current);
      else if (name === "rPh") phonetic = false;
      else if (name === "t") inText = false;
    },
    text(raw) {
      if (inText) current += unescape(raw);
    },
  });
  return strings;
}

/** Number format of each cell style, in the order cells refer to them. */
function cellFormats(zip: Zip, path: string, check: Check): NumberFormat[] {
  const codes = new Map<number, string>();
  const ids: number[] = [];
  let inCellStyles = false;
  parseXml(zip.xml("xl/styles.xml") ?? "", path, check, {
    open(name, raw) {
      if (name === "numFmt") {
        const a = attributes(raw);
        codes.set(Number(a["numFmtId"]), a["formatCode"] ?? "");
      } else if (name === "cellXfs") inCellStyles = true;
      else if (name === "xf" && inCellStyles) ids.push(Number(attributes(raw)["numFmtId"] ?? 0));
    },
    close(name) {
      if (name === "cellXfs") inCellStyles = false;
    },
  });
  return ids.map((id) => formatOf(id, codes.get(id)));
}

const ADDRESS = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/i;

/** Column of a cell address such as "AB12", starting at 1; 0 when no sheet has such a cell. */
function columnOf(address: string): number {
  const found = ADDRESS.exec(address);
  if (!found || Number(found[2]) > MAX_ROW) return 0;
  let column = 0;
  for (const letter of found[1]!.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return column <= MAX_COLUMN ? column : 0;
}
function columnName(column: number): string {
  let name = "";
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

export interface Cell { column: number; value: string }

/** "B2: a | b |  | d": the address of the first value; small gaps stay as empty columns. */
export function rowLine(row: number, cells: Cell[]): string {
  let line = `${columnName(cells[0]!.column)}${row}: ${cells[0]!.value}`;
  for (let i = 1; i < cells.length; i++) {
    const gap = cells[i]!.column - cells[i - 1]!.column - 1;
    if (gap > MAX_GAP) line += ` | ${columnName(cells[i]!.column)}${row}: ${cells[i]!.value}`;
    else line += `${" | ".repeat(Math.max(gap, 0))} | ${cells[i]!.value}`;
  }
  return line;
}

const STOP = Symbol("limit reached");

export function readXlsx(data: Buffer, path: string, check: Check): Extracted {
  const zip = openZip(data, path, check);
  const workbook = zip.xml("xl/workbook.xml");
  if (workbook === null) throw invalid(path, "không phải file Excel: thiếu phần workbook");

  let from1904 = false;
  const sheets: { name: string; id: string; hidden: boolean }[] = [];
  parseXml(workbook, path, check, {
    open(name, raw) {
      if (name === "workbookPr") from1904 = /^(1|true)$/i.test(attributes(raw)["date1904"] ?? "");
      else if (name === "sheet") {
        const a = attributes(raw);
        sheets.push({ name: a["name"] ?? "", id: a["id"] ?? "", hidden: (a["state"] ?? "visible") !== "visible" });
      }
    },
  });
  const targets = new Map<string, string>();
  parseXml(zip.xml("xl/_rels/workbook.xml.rels") ?? "", path, check, {
    open(name, raw) {
      if (name !== "Relationship") return;
      const a = attributes(raw);
      const target = a["Target"] ?? "";
      targets.set(a["Id"] ?? "", target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    },
  });
  const strings = sharedStrings(zip, path, check);
  const formats = cellFormats(zip, path, check);

  const lines: string[] = [];
  const seen = new Set<string>();
  let cells = 0;
  let size = 0;
  let unsaved = 0;
  let unread = 0;
  const push = (line: string): void => {
    if ((size += line.length + 1) > MAX_CHARS) throw STOP;
    lines.push(line);
  };

  try {
    for (const sheet of sheets) {
      const target = targets.get(sheet.id);
      const xml = target?.includes("worksheets/") ? zip.xml(target) : null;
      if (xml === null) {
        unread++;
        continue;
      }
      push(`## ${sheet.name}${sheet.hidden ? " (ẩn)" : ""}`);
      let row = 0;
      let column = 0;
      let values: Cell[] = [];
      let cell: { type: string; style: number; value: string; formula: boolean } | undefined;
      let inValue = false;
      parseXml(xml, path, check, {
        open(name, raw) {
          if (name === "row") {
            const a = attributes(raw);
            row = Number(a["r"] ?? row + 1);
            if (!Number.isInteger(row) || row < 1 || row > MAX_ROW) throw damaged(path);
            column = 0;
            values = [];
            if (/^(1|true)$/.test(a["hidden"] ?? "")) seen.add("hiddenRows");
          } else if (name === "c") {
            if (++cells > MAX_CELLS) throw STOP;
            const a = attributes(raw);
            column = a["r"] === undefined ? column + 1 : columnOf(a["r"]);
            // Refused rather than skipped: a cell left out would be text lost without a word.
            if (column < 1 || column > MAX_COLUMN) throw damaged(path);
            cell = { type: a["t"] ?? "n", style: Number(a["s"] ?? 0), value: "", formula: false };
          } else if (name === "col") {
            if (/^(1|true)$/.test(attributes(raw)["hidden"] ?? "")) seen.add("hiddenRows");
          } else if (!cell) return;
          else if (name === "v" || name === "t") inValue = true;
          else if (name === "f") cell.formula = true;
        },
        close(name) {
          if (name === "v" || name === "t") inValue = false;
          else if (name === "c" && cell) {
            let value = cell.value;
            if (cell.formula) seen.add("formulas");
            if (cell.formula && value === "") unsaved++;
            if (value !== "") {
              if (cell.type === "s") {
                const shared = strings[Number(value)];
                if (shared === undefined) throw damaged(path);
                value = shared;
              } else if (cell.type === "b") value = value === "1" ? "TRUE" : "FALSE";
              else if (cell.type === "n") {
                const format = formats[cell.style] ?? "number";
                if (format !== "number") value = dateText(Number(value), format, from1904) ?? value;
              }
            }
            value = value.replace(/[\r\n\t]+/g, " ");
            if (value !== "") values.push({ column, value });
            cell = undefined;
          } else if (name === "row" && values.length) push(rowLine(row, values));
        },
        text(raw) {
          if (inValue && cell) cell.value += unescape(raw);
        },
      });
    }
  } catch (e) {
    if (e !== STOP) throw e;
    seen.add("cut");
  }

  const notes = ["số giữ nguyên như lưu trong file (không áp định dạng %, tiền tệ, làm tròn); ngày giờ đổi sang YYYY-MM-DD"];
  if (seen.has("formulas")) notes.push("công thức: lấy giá trị đã lưu lần cuối, không tính lại");
  if (unsaved) notes.push(`${unsaved} ô công thức chưa có giá trị lưu nên để trống`);
  if (seen.has("hiddenRows")) notes.push("hàng và cột ẩn vẫn được lấy");
  if (zip.names.some((n) => /^xl\/(charts|drawings|media)\/|^xl\/comments|^xl\/threadedComments\//.test(n)))
    notes.push("biểu đồ, hình ảnh và ghi chú ô không có");
  if (unread) notes.push(`${unread} trang tính kiểu biểu đồ hoặc thiếu dữ liệu không được lấy`);
  if (seen.has("cut")) notes.push(`quá dài: dừng sau ${MAX_CELLS} ô hoặc ${MAX_CHARS / 1024 / 1024} triệu chữ, phần sau không lấy`);
  return { kind: "xlsx", text: lines.map((l) => `${l}\n`).join(""), notes, cut: (seen.has("cut") ? 1 : 0) + unread, work: zip.inflated() };
}
