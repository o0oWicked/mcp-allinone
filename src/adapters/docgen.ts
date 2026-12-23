// Making Word and Excel files: the zip is written by hand, nothing is ever overwritten, and the result is
// read back with our own readers before it is called done.
import { readFileSync } from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";
import { requireWrite } from "../core/cards.ts";
import { AioError } from "../core/errors.ts";
import { labelRank } from "../core/label.ts";
import type { Ctx, Workspace } from "../core/types.ts";
import { findWorkspace, locateTarget, readChecked } from "./files.ts";
import { attributes, documentKind, openZip, parseXml, readDocx, readXlsx } from "./office.ts";
import { type ChangeResult, commit, MASK, MAX_FILE_BYTES, type Step } from "./write.ts";

const MAX_MARKDOWN = 1_000_000;
const MAX_VALUE = 100_000;
/** Characters that all the values put into one template may take together. */
const MAX_FILLED = 5_000_000;
const MAX_SHEETS = 50;
const MAX_COLUMNS = 200;
const MAX_CELLS = 200_000;
const MAX_CELL_TEXT = 32_767;
const MAX_TABLE_COLUMNS = 63;

export interface Column { title: string; type?: "chu" | "so" | "ngay" | "tien"; width?: number }
export interface Sheet { name: string; columns: Column[]; rows: (string | number | null)[][]; total?: boolean }
export interface TemplateRef { workspace: string; path: string }
export type Content =
  | { kind: "word"; markdown: string; template?: TemplateRef }
  | { kind: "word_mau"; template: TemplateRef; values: Record<string, string> }
  | { kind: "excel"; sheets: Sheet[] };

const invalid = (why: string) => new AioError("INVALID", why);
const noCheck = (): void => {};

// ---------- zip and XML ----------

type Parts = Map<string, Buffer>;

export function writeZip(parts: Parts, when: number): Buffer {
  const d = new Date(when);
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of parts) {
    const packed = deflateRawSync(data);
    const label = Buffer.from(name, "utf8");
    // Version 20, names in UTF-8, deflate, time, date, crc, both sizes, name length, no extra field.
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(0x0800, 2);
    fields.writeUInt16LE(8, 4);
    fields.writeUInt16LE(time, 6);
    fields.writeUInt16LE(date, 8);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(packed.length, 14);
    fields.writeUInt32LE(data.length, 18);
    fields.writeUInt16LE(label.length, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), fields, label, packed]);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    fields.copy(head, 6);
    head.writeUInt32LE(offset, 42);
    locals.push(local);
    central.push(head, label);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.size, 8);
  end.writeUInt16LE(parts.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Characters XML cannot hold are dropped; the rest is escaped. */
const esc = (s: string): string =>
  s.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const part = (body: string): Buffer => Buffer.from(HEAD + body, "utf8");

const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL = `${NS_REL}/`;
const OOXML = "application/vnd.openxmlformats-officedocument";

const contentTypes = (overrides: [string, string][]): Buffer => part(
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${
    overrides.map(([name, type]) => `<Override PartName="/${name}" ContentType="${OOXML}.${type}+xml"/>`).join("")}</Types>`);

const relationships = (list: [string, string][]): Buffer => part(
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${
    list.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${REL}${type}" Target="${target}"/>`).join("")}</Relationships>`);

// ---------- Markdown ----------

export interface Span { text: string; bold?: boolean; italic?: boolean; code?: boolean; br?: boolean }
export type Block =
  | { kind: "heading"; level: number; spans: Span[] }
  | { kind: "para"; spans: Span[]; style?: "quote" | "code" }
  | { kind: "item"; list: number; ordered: boolean; level: number; start: number; spans: Span[] }
  | { kind: "table"; rows: Span[][][]; align: string[] }
  | { kind: "break" }
  | { kind: "rule" };

type Token = { text: string; code?: boolean } | { br: true } | { mark: string; open: boolean; close: boolean; role?: 1 | -1 };

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** Bold, italic, code and links. One pass over the string: a hostile one cannot make it slow. */
export function inline(source: string): Span[] {
  const tokens: Token[] = [];
  let plain = "";
  const flush = (): void => {
    if (plain) tokens.push({ text: plain });
    plain = "";
  };
  /** Next position of a character at or after `from`; remembered, so repeated asking stays linear. */
  const finder = (char: string) => {
    let found = -2;
    return (from: number): number => (found === -1 || found >= from ? found : (found = source.indexOf(char, from)));
  };
  const tick = finder("`");
  const bracket = finder("]");
  const paren = finder(")");

  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === "\\" && /[!-/:-@[-`{-~]/.test(source[i + 1] ?? "")) plain += source[++i];
    else if (c === "\n") {
      flush();
      tokens.push({ br: true });
    } else if (c === "`") {
      const end = tick(i + 1);
      if (end < 0) plain += c;
      else {
        flush();
        tokens.push({ text: source.slice(i + 1, end), code: true });
        i = end;
      }
    } else if (c === "[") {
      const close = bracket(i + 1);
      const end = close >= 0 && source[close + 1] === "(" ? paren(close + 2) : -1;
      if (end < 0) plain += c;
      else {
        // Links are written out as text: a document must not carry an address the reader cannot see.
        const label = source.slice(i + 1, close);
        const url = source.slice(close + 2, end).trim();
        if (plain.endsWith("!")) plain = plain.slice(0, -1);
        plain += label === url || !url ? label : `${label} (${url})`;
        i = end;
      }
    } else if (c === "*" || c === "_") {
      let n = 1;
      while (source[i + n] === c) n++;
      const before = source[i - 1] ?? " ";
      const after = source[i + n] ?? " ";
      let open = !/\s/.test(after);
      let close = !/\s/.test(before);
      if (c === "_") {
        open &&= !WORD_CHAR.test(before);
        close &&= !WORD_CHAR.test(after);
      }
      if (n > 3 || (!open && !close)) plain += c.repeat(n);
      else {
        flush();
        for (const size of n === 3 ? [2, 1] : [n]) tokens.push({ mark: c.repeat(size), open, close });
      }
      i += n - 1;
    } else plain += c;
  }
  flush();

  const waiting = new Map<string, Extract<Token, { mark: string }>[]>();
  for (const token of tokens) {
    if (!("mark" in token)) continue;
    const stack = waiting.get(token.mark) ?? [];
    waiting.set(token.mark, stack);
    if (token.close && stack.length) {
      stack.pop()!.role = 1;
      token.role = -1;
    } else if (token.open) stack.push(token);
  }

  const spans: Span[] = [];
  let bold = 0;
  let italic = 0;
  for (const token of tokens) {
    if ("br" in token) spans.push({ text: "", br: true });
    else if ("mark" in token) {
      if (!token.role) spans.push({ text: token.mark, bold: bold > 0, italic: italic > 0 });
      else if (token.mark.length === 2) bold += token.role;
      else italic += token.role;
    } else spans.push({ text: token.text, bold: bold > 0, italic: italic > 0, code: token.code });
  }
  return spans;
}

const PAGE_BREAK = /^(\\pagebreak|\\newpage|<!--\s*pagebreak\s*-->|\[pagebreak\])$/i;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/;
const ITEM = /^([ \t]*)([-*+]|(\d{1,9})[.)])[ \t]+(.*)$/;
const QUOTE = /^ {0,3}>[ \t]?(.*)$/;

/** The cells of one table line; "\|" is a bar inside a cell. */
function cells(line: string): string[] {
  const out = line.trim().replaceAll("\\|", "\u0001").split("|").map((c) => c.replaceAll("\u0001", "|").trim());
  if (out[0] === "") out.shift();
  if (out.at(-1) === "") out.pop();
  return out;
}
const isDivider = (line: string): boolean => line.includes("-") && cells(line).length > 0 && cells(line).every((c) => /^:?-+:?$/.test(c));

export function markdownBlocks(markdown: string): Block[] {
  const lines = markdown.split(/\r\n|[\r\n\u2028\u2029]/);
  const blocks: Block[] = [];
  let text: { lines: string[]; style?: "quote" } | undefined;
  let item: { block: Extract<Block, { kind: "item" }>; source: string } | undefined;
  /** Indents of the list levels open now. */
  let indents: number[] = [];
  let lists = 0;

  /** Lines of one paragraph; two spaces or a backslash at the end of a line break it there. */
  const join = (parts: string[]): string =>
    parts.map((line, i) => {
      if (i === parts.length - 1) return line.trim();
      const hard = / {2}$|\\$/.test(line);
      return hard ? `${line.trim().replace(/\\$/, "")}\n` : `${line.trim()} `;
    }).join("");
  const closeText = (): void => {
    if (text) blocks.push({ kind: "para", spans: inline(join(text.lines)), style: text.style });
    text = undefined;
  };
  const closeItem = (): void => {
    if (item) item.block.spans = inline(item.source);
    item = undefined;
  };
  const close = (): void => {
    closeText();
    closeItem();
    indents = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const bare = line.trim();
    if (!bare) {
      closeText();
      closeItem();
      continue;
    }
    if (bare.startsWith("```") || bare.startsWith("~~~")) {
      close();
      const fence = bare.slice(0, 3);
      for (i++; i < lines.length && !lines[i]!.trim().startsWith(fence); i++)
        blocks.push({ kind: "para", style: "code", spans: [{ text: lines[i]!, code: true }] });
      continue;
    }
    if (PAGE_BREAK.test(bare)) {
      close();
      blocks.push({ kind: "break" });
      continue;
    }
    if (bare.startsWith("<!--") && bare.endsWith("-->")) continue;
    const heading = HEADING.exec(line);
    if (heading) {
      close();
      let title = heading[2]!.trimEnd();
      let end = title.length;
      while (end > 0 && title[end - 1] === "#") end--;
      if (end === 0 || /\s/.test(title[end - 1]!)) title = title.slice(0, end).trimEnd();
      blocks.push({ kind: "heading", level: heading[1]!.length, spans: inline(title) });
      continue;
    }
    if (RULE.test(line)) {
      close();
      blocks.push({ kind: "rule" });
      continue;
    }
    if (bare.includes("|") && i + 1 < lines.length && isDivider(lines[i + 1]!)) {
      close();
      const align = cells(lines[i + 1]!).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
      const rows = [cells(line)];
      for (i += 2; i < lines.length && lines[i]!.includes("|") && lines[i]!.trim(); i++) rows.push(cells(lines[i]!));
      i--;
      const width = rows.reduce((max, r) => Math.max(max, r.length), 1);
      if (width > MAX_TABLE_COLUMNS) throw invalid(`Bảng có ${width} cột, Word chỉ nhận tối đa ${MAX_TABLE_COLUMNS}. Tách bảng ra.`);
      blocks.push({ kind: "table", align, rows: rows.map((r) => Array.from({ length: width }, (_, c) => inline(r[c] ?? ""))) });
      continue;
    }
    const quote = QUOTE.exec(line);
    if (quote) {
      if (text?.style !== "quote") close();
      if (quote[1]!.trim()) (text ??= { lines: [], style: "quote" }).lines.push(quote[1]!);
      else closeText();
      continue;
    }
    const listed = ITEM.exec(line);
    if (listed) {
      closeText();
      closeItem();
      const indent = listed[1]!.replaceAll("\t", "    ").length;
      const previous = blocks.at(-1);
      if (previous?.kind !== "item") {
        indents = [];
        lists++;
      }
      while (indents.length && indent < indents.at(-1)!) indents.pop();
      if (!indents.length || indent > indents.at(-1)!) indents.push(indent);
      const block: Extract<Block, { kind: "item" }> = {
        kind: "item", list: lists, ordered: listed[3] !== undefined, level: Math.min(indents.length - 1, 8),
        start: listed[3] === undefined ? 1 : Number(listed[3]), spans: [],
      };
      blocks.push(block);
      item = { block, source: listed[4]!.trim() };
      continue;
    }
    if (item) item.source += ` ${bare}`;
    else {
      indents = [];
      if (text?.style === "quote") closeText();
      (text ??= { lines: [] }).lines.push(line);
    }
  }
  close();
  return blocks;
}

// ---------- Word ----------

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const PAGE = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1701" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr>';
const TEXT_WIDTH = 11906 - 1701 - 1134;
const FONT = (name: string) => `<w:rFonts w:ascii="${name}" w:hAnsi="${name}" w:eastAsia="${name}" w:cs="${name}"/>`;

interface Style { key: string; id: string; xml: (id: string) => string }

const paragraphStyle = (name: string, pPr: string, rPr: string) => (id: string) =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr>${pPr}</w:pPr><w:rPr>${rPr}</w:rPr></w:style>`;
const size = (points: number) => `<w:sz w:val="${points * 2}"/><w:szCs w:val="${points * 2}"/>`;

/** The styles the body uses, found in a template by name and added to it when it has none. */
const STYLES: Style[] = [
  ...[16, 14, 13, 13, 13, 13].map((points, i): Style => ({
    key: `heading ${i + 1}`, id: `Heading${i + 1}`,
    xml: paragraphStyle(`heading ${i + 1}`,
      `<w:keepNext/><w:keepLines/><w:spacing w:before="${i < 2 ? 240 : 120}" w:after="120"/><w:outlineLvl w:val="${i}"/>`,
      `<w:b/><w:bCs/>${i > 2 ? "<w:i/><w:iCs/>" : ""}${size(points)}`),
  })),
  { key: "quote", id: "Quote", xml: paragraphStyle("Quote", '<w:ind w:left="720" w:right="720"/>', "<w:i/><w:iCs/>") },
  { key: "list paragraph", id: "ListParagraph", xml: paragraphStyle("List Paragraph", '<w:spacing w:after="60"/>', "") },
  { key: "code", id: "Code", xml: paragraphStyle("Code", '<w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:ind w:left="360"/>', `${FONT("Consolas")}${size(11)}`) },
  {
    key: "table grid", id: "TableGrid",
    xml: (id) => `<w:style w:type="table" w:styleId="${id}"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>${
      ["top", "left", "bottom", "right", "insideH", "insideV"].map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="000000"/>`).join("")
    }</w:tblBorders><w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>`,
  },
];
type Ids = Map<string, string>;
const OWN_IDS: Ids = new Map(STYLES.map((s) => [s.key, s.id]));

const ownStyles = (): Buffer => part(
  `<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr>${FONT("Times New Roman")}${size(13)}<w:lang w:val="vi-VN" w:eastAsia="vi-VN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${
    STYLES.map((s) => s.xml(s.id)).join("")}</w:styles>`);

const BULLETS = ["•", "–", "▪"];
const NUMBERS: [string, (n: number) => string][] = [["decimal", (n) => `%${n}.`], ["lowerLetter", (n) => `%${n})`], ["lowerRoman", (n) => `%${n}.`]];
const levels = (of: (i: number) => [string, string]): string =>
  Array.from({ length: 9 }, (_, i) => {
    const [format, mark] = of(i);
    return `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${mark}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (i + 1)}" w:hanging="360"/></w:pPr></w:lvl>`;
  }).join("");
const abstractList = (id: number, ordered: boolean): string =>
  `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>${
    levels((i) => (ordered ? [NUMBERS[i % 3]![0], NUMBERS[i % 3]![1](i + 1)] : ["bullet", BULLETS[i % 3]!]))}</w:abstractNum>`;

/**
 * Numbering for one body: one shared list of bullets, and a fresh one for every numbered list, so that
 * each starts over. `base` is above the ids a template already uses.
 */
function numbering(blocks: Block[], base: number) {
  const bullets = base + 1;
  const nums = [`<w:num w:numId="${bullets}"><w:abstractNumId w:val="${base}"/></w:num>`];
  const byList = new Map<number, number>();
  for (const b of blocks) {
    if (b.kind !== "item" || !b.ordered || byList.has(b.list)) continue;
    const id = base + 2 + byList.size;
    byList.set(b.list, id);
    nums.push(`<w:num w:numId="${id}"><w:abstractNumId w:val="${base + 1}"/><w:lvlOverride w:ilvl="${b.level}"><w:startOverride w:val="${b.start}"/></w:lvlOverride></w:num>`);
  }
  return {
    abstract: abstractList(base, false) + abstractList(base + 1, true),
    nums: nums.join(""),
    idOf: (b: Extract<Block, { kind: "item" }>): number => (b.ordered ? byList.get(b.list)! : bullets),
  };
}

function runs(spans: Span[], bold = false): string {
  return spans.map((s) => {
    if (s.br) return "<w:r><w:br/></w:r>";
    if (!s.text) return "";
    const props = `${s.code ? FONT("Consolas") : ""}${s.bold || bold ? "<w:b/><w:bCs/>" : ""}${s.italic ? "<w:i/><w:iCs/>" : ""}`;
    const inside = s.text.split("\t").map((t) => (t ? `<w:t xml:space="preserve">${esc(t)}</w:t>` : "")).join("<w:tab/>");
    return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}${inside}</w:r>`;
  }).join("");
}

const paragraph = (pPr: string, inside: string): string => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${inside}</w:p>`;

/** Column widths from what is in them: each step goes to the column where it saves the most wrapped lines. */
function columnWidths(rows: Span[][][]): number[] {
  const CHAR = 135, PADDING = 240, STEP = 150, SHORT = 7;
  // The first rows are enough to judge by, and keep a long table cheap.
  const cells = rows[0]!.map((_, c) => rows.slice(0, 100).map((row) =>
    (row[c] ?? []).map((s) => (s.br ? " " : s.text)).join("").split(/\s+/).filter(Boolean).map((w) => Math.min(w.length, 200)).slice(0, 200)));
  /** Squared, so that one very tall cell counts for more than several of two lines. */
  const cost = (words: number[][], width: number) => {
    const room = Math.max(1, Math.floor((width - PADDING) / CHAR));
    return words.reduce((sum, cell) => {
      let lines = 1;
      let used = 0;
      for (const w of cell) {
        if (used && used + 1 + w > room) { lines++; used = 0; }
        used += (used ? 1 : 0) + w;
        // A broken word reads badly, so it weighs more than the line it adds.
        if (used > room) { lines += Math.ceil(used / room); used %= room; }
      }
      return sum + lines ** 2;
    }, 0);
  };
  const longest = cells.map((words) => Math.max(1, ...words.flat()));
  const start = longest.map((w) => Math.min(w, SHORT) * CHAR + PADDING);
  const shrink = Math.min(1, TEXT_WIDTH / start.reduce((a, b) => a + b, 0));
  const widths = start.map((w) => Math.floor(w * shrink));
  const costs = widths.map((w, c) => cost(cells[c]!, w));
  for (let left = TEXT_WIDTH - widths.reduce((a, b) => a + b, 0); left >= STEP; left -= STEP) {
    // Look a few steps ahead: one step alone may not be enough to fit the next word.
    const gains = widths.map((w, c) => Math.max(...[1, 3, 6].map((n) => (costs[c]! - cost(cells[c]!, w + n * STEP)) / n)));
    const best = Math.max(...gains);
    const at = best > 0 ? gains.indexOf(best) : widths.indexOf(Math.max(...widths));
    widths[at]! += STEP;
    costs[at] = cost(cells[at]!, widths[at]!);
  }
  return widths;
}

function table(block: Extract<Block, { kind: "table" }>, ids: Ids): string {
  const widths = columnWidths(block.rows);
  const rows = block.rows.map((row, r) => `<w:tr>${r === 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${row.map((spans, c) =>
    `<w:tc><w:tcPr><w:tcW w:w="${widths[c]}" w:type="dxa"/></w:tcPr>${paragraph(
      `<w:spacing w:after="0"/>${block.align[c] ? `<w:jc w:val="${block.align[c]}"/>` : ""}`, runs(spans, r === 0))}</w:tc>`).join("")}</w:tr>`);
  return `<w:tbl><w:tblPr><w:tblStyle w:val="${ids.get("table grid")}"/><w:tblW w:w="5000" w:type="pct"/><w:tblLayout w:type="fixed"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/></w:tblPr><w:tblGrid>${
    widths.map((w) => `<w:gridCol w:w="${w}"/>`).join("")}</w:tblGrid>${rows.join("")}</w:tbl>`;
}

function bodyXml(blocks: Block[], ids: Ids, numIdOf: (b: Extract<Block, { kind: "item" }>) => number): string {
  const styled = (key: string) => `<w:pStyle w:val="${ids.get(key)}"/>`;
  const out = blocks.map((b, i): string => {
    switch (b.kind) {
      case "heading": return paragraph(styled(`heading ${b.level}`), runs(b.spans));
      case "para": return paragraph(b.style ? styled(b.style) : "", runs(b.spans));
      case "item": return paragraph(`${styled("list paragraph")}<w:numPr><w:ilvl w:val="${b.level}"/><w:numId w:val="${numIdOf(b)}"/></w:numPr>`, runs(b.spans));
      case "break": return paragraph("", '<w:r><w:br w:type="page"/></w:r>');
      case "rule": return paragraph('<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="auto"/></w:pBdr>', "");
      // Word joins two tables that touch, and wants a paragraph after the last one.
      case "table": return table(b, ids) + (blocks[i + 1] === undefined || blocks[i + 1]!.kind === "table" ? "<w:p/>" : "");
    }
  });
  return out.join("") || "<w:p/>";
}

const WORD_TYPES: [string, string][] = [
  ["word/document.xml", "wordprocessingml.document.main"], ["word/styles.xml", "wordprocessingml.styles"],
  ["word/numbering.xml", "wordprocessingml.numbering"], ["word/settings.xml", "wordprocessingml.settings"],
];

function newWord(blocks: Block[]): Parts {
  const list = numbering(blocks, 0);
  return new Map([
    ["[Content_Types].xml", contentTypes(WORD_TYPES)],
    ["_rels/.rels", relationships([["officeDocument", "word/document.xml"]])],
    ["word/document.xml", part(`<w:document xmlns:w="${W}" xmlns:r="${NS_REL}"><w:body>${bodyXml(blocks, OWN_IDS, list.idOf)}${PAGE}</w:body></w:document>`)],
    ["word/styles.xml", ownStyles()],
    ["word/numbering.xml", part(`<w:numbering xmlns:w="${W}">${list.abstract}${list.nums}</w:numbering>`)],
    ["word/settings.xml", part(`<w:settings xmlns:w="${W}"><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`)],
    ["word/_rels/document.xml.rels", relationships([["styles", "styles.xml"], ["numbering", "numbering.xml"], ["settings", "settings.xml"]])],
  ]);
}

// ---------- Word templates ----------

/** `xml` without the elements `drop` picks. Found by parsing, so no other way of writing them slips past. */
function without(xml: string, path: string, drop: (name: string, a: Record<string, string>) => boolean): string {
  const cuts: [number, number][] = [];
  let depth = 0;
  let cutting = 0;
  let start = 0;
  parseXml(xml, path, noCheck, {
    open(name, raw, from) {
      depth++;
      if (!cutting && drop(name, attributes(raw))) {
        cutting = depth;
        start = from;
      }
    },
    close(_, __, to) {
      if (depth === cutting) {
        cuts.push([start, to]);
        cutting = 0;
      }
      depth--;
    },
  });
  let out = "";
  let last = 0;
  for (const [from, to] of cuts) {
    out += xml.slice(last, from);
    last = to;
  }
  return out + xml.slice(last);
}

/**
 * The parts of a template, without what would reach outside the new document: the link to the template
 * it was made from and any mail-merge source are removed; other outside links and macros are refused.
 */
function templateParts(data: Buffer, path: string): Parts {
  const zip = openZip(data, path, noCheck);
  const parts: Parts = new Map();
  const macro = () => invalid(`Mẫu "${path}" có macro hoặc ActiveX nên không dùng làm mẫu.`);
  for (const name of zip.names) {
    if (name.endsWith("/")) continue;
    if (/(^|\/)(vbaProject\.bin|vbaData\.xml)$|^word\/activeX\//i.test(name)) throw macro();
    parts.set(name, zip.read(name)!);
  }
  if (!parts.has("word/document.xml") || !parts.has("[Content_Types].xml")) throw invalid(`"${path}" không phải file Word dùng làm mẫu được.`);
  for (const [name, bytes] of parts) {
    if (!/\.(xml|rels)$/i.test(name)) continue;
    // Anything but UTF-8 would be checked as garbage and used as it is.
    if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff) || bytes.subarray(0, 4).includes(0))
      throw invalid(`Mẫu "${path}" dùng mã hoá lạ. Mở bằng Word rồi lưu lại.`);
  }
  if (/vbaProject|macroEnabled/i.test(textOf(parts, "[Content_Types].xml"))) throw macro();
  for (const name of [...parts.keys()].filter((n) => /\.rels$/i.test(n))) {
    parts.set(name, Buffer.from(without(textOf(parts, name), path, (element, a) => {
      if (element !== "Relationship" || a["TargetMode"]?.toLowerCase() !== "external") return false;
      if (/\/(attachedTemplate|mailMergeSource|mailMergeHeaderSource)$/.test(a["Type"] ?? "")) return true;
      if ((a["Type"] ?? "").endsWith("/hyperlink")) return false;
      throw invalid(`Mẫu "${path}" có liên kết tới nơi khác (ảnh hoặc đối tượng nối từ ngoài). Mở bằng Word, bỏ liên kết rồi lưu lại.`);
    }), "utf8"));
  }
  if (parts.has("word/settings.xml"))
    parts.set("word/settings.xml", Buffer.from(without(textOf(parts, "word/settings.xml"), path, (element) => element === "attachedTemplate" || element === "mailMerge"), "utf8"));
  return parts;
}

const textOf = (parts: Parts, name: string): string => parts.get(name)!.toString("utf8");

/** Adds a part the template does not have, with its content type and its relationship from the body. */
function addPart(parts: Parts, name: string, type: string, rel: string, bytes: Buffer): void {
  parts.set(name, bytes);
  const types = textOf(parts, "[Content_Types].xml");
  if (!types.includes(`"/${name}"`))
    parts.set("[Content_Types].xml", Buffer.from(types.replace("</Types>", () => `<Override PartName="/${name}" ContentType="${OOXML}.${type}+xml"/></Types>`), "utf8"));
  const relsName = "word/_rels/document.xml.rels";
  if (!parts.has(relsName)) parts.set(relsName, relationships([]));
  let rels = textOf(parts, relsName).replace(/<Relationships([^<>]*)\/>/, "<Relationships$1></Relationships>");
  rels = rels.replace("</Relationships>", () => `<Relationship Id="rIdAio${rel}" Type="${REL}${rel}" Target="${name.slice(5)}"/></Relationships>`);
  parts.set(relsName, Buffer.from(rels, "utf8"));
}

/** Style ids of the template for what the body needs, adding the ones it lacks. */
function templateStyles(parts: Parts, path: string): Ids {
  if (!parts.has("word/styles.xml")) {
    addPart(parts, "word/styles.xml", "wordprocessingml.styles", "styles", ownStyles());
    return OWN_IDS;
  }
  const xml = textOf(parts, "word/styles.xml");
  const byName: Ids = new Map();
  const taken = new Set<string>();
  let id: string | undefined;
  parseXml(xml, path, noCheck, {
    open(name, raw) {
      if (name === "style") taken.add((id = attributes(raw)["styleId"] ?? ""));
      else if (name === "name" && id !== undefined) byName.set((attributes(raw)["val"] ?? "").toLowerCase(), id);
    },
    close(name) {
      if (name === "style") id = undefined;
    },
  });
  const ids: Ids = new Map();
  let added = "";
  for (const style of STYLES) {
    let found = byName.get(style.key);
    if (found === undefined) {
      found = style.id;
      while (taken.has(found)) found = `Aio${found}`;
      added += style.xml(found);
    }
    ids.set(style.key, found);
  }
  if (added) {
    if (!xml.includes("</w:styles>")) throw invalid(`Mẫu "${path}" có phần kiểu chữ không đúng cấu trúc.`);
    parts.set("word/styles.xml", Buffer.from(xml.replace("</w:styles>", () => `${added}</w:styles>`), "utf8"));
  }
  return ids;
}

/** Our lists added beside the template's own. */
function templateNumbering(parts: Parts, blocks: Block[]) {
  const old = parts.has("word/numbering.xml") ? textOf(parts, "word/numbering.xml") : "";
  let base = 0;
  for (const m of old.matchAll(/w:(?:abstractNumId|numId)="(\d{1,9})"/g)) base = Math.max(base, Number(m[1]) + 1);
  const list = numbering(blocks, base);
  if (!old.includes("</w:numbering>")) {
    addPart(parts, "word/numbering.xml", "wordprocessingml.numbering", "numbering", part(`<w:numbering xmlns:w="${W}">${list.abstract}${list.nums}</w:numbering>`));
    return list;
  }
  // The schema wants every abstractNum before the first num.
  const first = old.search(/<w:num[ >]/);
  const at = first >= 0 ? first : old.indexOf("</w:numbering>");
  const merged = old.slice(0, at) + list.abstract + old.slice(at);
  parts.set("word/numbering.xml", Buffer.from(merged.replace("</w:numbering>", () => `${list.nums}</w:numbering>`), "utf8"));
  return list;
}

/** The template's styles, page setup, headers and footers around a new body. */
function fromTemplate(data: Buffer, path: string, blocks: Block[]): { parts: Parts; ids: Ids } {
  const parts = templateParts(data, path);
  const xml = textOf(parts, "word/document.xml");
  let depth = 0;
  let bodyDepth = -1;
  let bodyStart = -1;
  let bodyEnd = -1;
  let page: [number, number] | undefined;
  let pageStart = -1;
  parseXml(xml, path, noCheck, {
    open(name, _, from, to) {
      depth++;
      if (name === "body" && bodyDepth < 0) {
        bodyDepth = depth;
        bodyStart = to;
      } else if (name === "sectPr" && depth === bodyDepth + 1) pageStart = from;
    },
    close(name, from, to) {
      if (name === "sectPr" && depth === bodyDepth + 1) page = [pageStart, to];
      else if (name === "body" && depth === bodyDepth) bodyEnd = from;
      depth--;
    },
  });
  if (bodyStart < 0 || bodyEnd < bodyStart || !xml.slice(0, bodyStart).endsWith("<w:body>")) throw invalid(`Mẫu "${path}" có phần nội dung không đúng cấu trúc.`);
  const ids = templateStyles(parts, path);
  const list = templateNumbering(parts, blocks);
  const setup = page ? xml.slice(page[0], page[1]) : PAGE;
  parts.set("word/document.xml", Buffer.from(xml.slice(0, bodyStart) + bodyXml(blocks, ids, list.idOf) + setup + xml.slice(bodyEnd), "utf8"));
  // Comments and notes belonged to the body that is gone. Separator notes stay: Word needs them.
  for (const name of ["word/footnotes.xml", "word/endnotes.xml"]) {
    if (!parts.has(name)) continue;
    parts.set(name, Buffer.from(without(textOf(parts, name), path, (element, a) => (element === "footnote" || element === "endnote") && a["type"] === undefined), "utf8"));
  }
  return { parts, ids };
}

const FIELD = /\{\{\s*([\p{L}\p{N}_.-]{1,80})\s*\}\}/gu;
const FILLED_PARTS = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/;

interface Piece { from: number; to: number; text: string; changed?: boolean }
const unescapeXml = (s: string): string =>
  s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g, (whole, name: string) => {
    if (name[0] !== "#") return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[name]!;
    const code = name[1] === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** The text pieces of every paragraph, in order: a placeholder may be split over several of them. */
function paragraphsOf(xml: string, path: string): Piece[][] {
  const done: Piece[][] = [];
  const stack: Piece[][] = [];
  let open: { from: number; contentFrom: number } | undefined;
  parseXml(xml, path, noCheck, {
    open(name, raw, from, to) {
      if (name === "p") stack.push([]);
      else if (name === "t" && !raw.endsWith("/")) open = { from, contentFrom: to };
    },
    close(name, from, to) {
      if (name === "t" && open) {
        stack.at(-1)?.push({ from: open.from, to, text: unescapeXml(xml.slice(open.contentFrom, from)) });
        open = undefined;
      } else if (name === "p") {
        const pieces = stack.pop();
        if (pieces?.length) done.push(pieces);
      }
    },
  });
  return done;
}

const textElement = (text: string): string =>
  text.split("\n").map((line) => line.split("\t").map((t) => `<w:t xml:space="preserve">${esc(t)}</w:t>`).join("<w:tab/>")).join("<w:br/>");

/** Replaces the placeholders of one part; `used` counts them by name. */
function fill(xml: string, path: string, values: Record<string, string>, used: Map<string, number>, size: { left: number }): string {
  const edits: Piece[] = [];
  for (const paragraph of paragraphsOf(xml, path)) {
    const pieces = paragraph.filter((p) => p.text);
    const joined = pieces.map((p) => p.text).join("");
    const found = [...joined.matchAll(FIELD)];
    if (!found.length) continue;
    for (const m of found) {
      used.set(m[1]!, (used.get(m[1]!) ?? 0) + 1);
      size.left -= values[m[1]!]?.length ?? 0;
    }
    if (size.left < 0) throw new AioError("TOO_LARGE", `Điền xong mẫu "${path}" sẽ quá lớn. Rút ngắn giá trị hoặc chia thành nhiều file.`);
    const fields = found.filter((m) => Object.hasOwn(values, m[1]!));
    let start = 0;
    let next = 0;
    // One walk over pieces and fields together. A value goes into the piece where its field begins.
    for (const piece of pieces) {
      const end = start + piece.text.length;
      const text: string[] = [];
      let at = start;
      for (; next < fields.length && fields[next]!.index < end; next++) {
        const from = fields[next]!.index;
        const to = from + fields[next]![0].length;
        if (from >= start) text.push(joined.slice(at, from), values[fields[next]![1]!]!);
        piece.changed = true;
        at = Math.min(to, end);
        if (to > end) break; // the rest of this field is in the next piece
      }
      text.push(joined.slice(at, end));
      if (piece.changed) piece.text = text.join("");
      start = end;
    }
    for (const p of pieces) if (p.changed) edits.push(p);
  }
  edits.sort((a, b) => a.from - b.from);
  let out = "";
  let last = 0;
  for (const e of edits) {
    out += xml.slice(last, e.from) + textElement(e.text);
    last = e.to;
  }
  return out + xml.slice(last);
}

function filled(data: Buffer, path: string, values: Record<string, string>): { parts: Parts; used: Map<string, number> } {
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== "string" || value.length > MAX_VALUE) throw invalid(`Giá trị của "${name}" phải là chữ, không quá ${MAX_VALUE} ký tự.`);
    if (value.includes(MASK)) throw invalid(`Giá trị của "${name}" còn chỗ "${MASK}": đó là phần bị che khi đọc, không phải nội dung thật.`);
  }
  const parts = templateParts(data, path);
  const used = new Map<string, number>();
  const size = { left: MAX_FILLED };
  for (const name of [...parts.keys()].filter((n) => FILLED_PARTS.test(n)))
    parts.set(name, Buffer.from(fill(textOf(parts, name), path, values, used, size), "utf8"));
  const missing = [...used.keys()].filter((name) => !Object.hasOwn(values, name));
  const unknown = Object.keys(values).filter((name) => !used.has(name));
  if (missing.length || unknown.length)
    throw invalid(`Trường không khớp với mẫu "${path}". Thiếu giá trị: ${missing.join(", ") || "không"}. Mẫu không có: ${unknown.join(", ") || "không"}. Mẫu có các trường: ${[...used.keys()].join(", ") || "không có trường nào"}.`);
  return { parts, used };
}

/** The bytes of a template, read through the same walls as file_read. */
function readTemplate(ctx: Ctx, ref: TemplateRef, into: Workspace): { data: Buffer; path: string } {
  const ws = findWorkspace(ctx, ref.workspace, "doc");
  if (labelRank(ws.label) > labelRank(into.label))
    throw new AioError("FORBIDDEN", `Mẫu nằm trong thư mục nhãn ${ws.label}, cao hơn nơi lưu (${into.label}): tạo ở đó sẽ đưa nội dung xuống mức thấp hơn. Lưu vào thư mục cùng nhãn.`);
  const { data, segments } = readChecked(ws, ref.path, MAX_FILE_BYTES);
  const path = segments.join("/");
  if (!/\.docx$/i.test(path) || documentKind(path, data) !== "docx") throw invalid(`Mẫu phải là file .docx: "${path}".`);
  return { data, path };
}

// ---------- Excel ----------

interface Cell { xml: string; filled: boolean }

const columnName = (n: number): string => (n > 26 ? columnName(Math.floor((n - 1) / 26)) : "") + String.fromCharCode(65 + ((n - 1) % 26));

const DAY = 86_400_000;
/** "YYYY-MM-DD" or "DD/MM/YYYY" to an Excel date number; null when it is not a real day after 1900. */
function dateNumber(value: string): number | null {
  const iso = /^(\d{4})-(\d\d?)-(\d\d?)$/.exec(value);
  const local = /^(\d\d?)\/(\d\d?)\/(\d{4})$/.exec(value);
  const [y, m, d] = iso ? [+iso[1]!, +iso[2]!, +iso[3]!] : local ? [+local[3]!, +local[2]!, +local[1]!] : [0, 0, 0];
  const at = Date.UTC(y!, m! - 1, d);
  const back = new Date(at);
  if (y! < 1900 || y! > 9999 || back.getUTCMonth() !== m! - 1 || back.getUTCDate() !== d) return null;
  const serial = (at - Date.UTC(1899, 11, 30)) / DAY;
  // Excel counts a 29/02/1900 that never was, so the days before it are one lower.
  return serial < 61 ? serial - 1 : serial;
}

/** Cell styles, in the order of cellXfs below. */
const S = { plain: 0, header: 1, date: 2, money: 3, quoted: 4, totalText: 5, totalNumber: 6, totalMoney: 7 };
const SHEET_STYLES = part(
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="8">'
  + [[0, 0, ""], [0, 1, ""], [164, 0, ""], [3, 0, ""], [0, 0, ' quotePrefix="1"'], [0, 1, ""], [0, 1, ""], [3, 1, ""]]
    .map(([format, font, extra]) => `<xf numFmtId="${format}" fontId="${font}" fillId="0" borderId="0" xfId="0"${format ? ' applyNumberFormat="1"' : ""}${font ? ' applyFont="1"' : ""}${extra}/>`).join("")
  + '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');

const textCell = (ref: string, value: string, style: number): string =>
  `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ""}><is><t xml:space="preserve">${esc(value)}</t></is></c>`;
const numberCell = (ref: string, value: number, style: number): string => `<c r="${ref}"${style ? ` s="${style}"` : ""}><v>${value}</v></c>`;

function valueCell(column: Column, value: string | number | null, ref: string): Cell {
  if (value === null || value === "") return { xml: "", filled: false };
  const where = `ô ${ref} (cột "${column.title}")`;
  const type = column.type ?? "chu";
  if (type === "chu") {
    const s = String(value);
    if (s.length > MAX_CELL_TEXT) throw invalid(`Chữ ở ${where} dài hơn ${MAX_CELL_TEXT} ký tự.`);
    if (s.includes(MASK)) throw invalid(`Chữ ở ${where} còn chỗ "${MASK}": đó là phần bị che khi đọc.`);
    // Stored as text, never as a formula; the prefix keeps it text when someone edits the cell.
    return { xml: textCell(ref, s, /^[=+\-@]/.test(s) ? S.quoted : S.plain), filled: true };
  }
  if (type === "ngay") {
    const serial = typeof value === "string" ? dateNumber(value) : null;
    if (serial === null) throw invalid(`Ngày ở ${where} phải là "YYYY-MM-DD" hoặc "DD/MM/YYYY", nhận "${value}".`);
    return { xml: numberCell(ref, serial, S.date), filled: true };
  }
  const number = typeof value === "number" ? value : /^-?\d{1,15}(\.\d{1,10})?$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isFinite(number)) throw invalid(`Số ở ${where} phải là số, hoặc chuỗi chỉ gồm chữ số và dấu chấm thập phân, nhận "${value}".`);
  return { xml: numberCell(ref, number, type === "tien" ? S.money : S.plain), filled: true };
}

function worksheet(sheet: Sheet): { xml: Buffer; rows: number } {
  const { columns } = sheet;
  if (!columns.length || columns.length > MAX_COLUMNS) throw invalid(`Trang "${sheet.name}" cần từ 1 đến ${MAX_COLUMNS} cột.`);
  const widest = columns.map((c) => c.title.length);
  const sums = columns.map(() => 0);
  let filledRows = 0;
  const row = (n: number, list: string[]) => `<row r="${n}">${list.join("")}</row>`;
  const out = [row(1, columns.map((c, i) => textCell(`${columnName(i + 1)}1`, c.title, S.header)))];
  filledRows++;
  sheet.rows.forEach((values, r) => {
    if (values.length > columns.length) throw invalid(`Trang "${sheet.name}", dòng ${r + 1} có ${values.length} giá trị nhưng chỉ có ${columns.length} cột.`);
    const made = columns.map((column, i) => {
      const value = values[i] ?? null;
      const cell = valueCell(column, value, `${columnName(i + 1)}${r + 2}`);
      if (cell.filled) {
        widest[i] = Math.max(widest[i]!, Math.min(String(value).length, 80));
        if (column.type === "so" || column.type === "tien") sums[i]! += Number(value);
      }
      return cell;
    });
    if (made.some((c) => c.filled)) filledRows++;
    out.push(row(r + 2, made.map((c) => c.xml)));
  });
  const last = sheet.rows.length + 1;
  if (sheet.total) {
    const summed = columns.map((c) => c.type === "so" || c.type === "tien");
    if (!summed.some(Boolean) || !sheet.rows.length) throw invalid(`Trang "${sheet.name}": dòng tổng cần ít nhất một cột so hoặc tien và một dòng dữ liệu.`);
    const label = summed.indexOf(false);
    out.push(row(last + 1, columns.map((c, i) => {
      const name = columnName(i + 1);
      // The formula is ours, and it carries the value it comes to, for readers that do not calculate.
      if (summed[i]) return `<c r="${name}${last + 1}" s="${c.type === "tien" ? S.totalMoney : S.totalNumber}"><f>SUM(${name}2:${name}${last})</f><v>${sums[i]}</v></c>`;
      return i === label ? textCell(`${name}${last + 1}`, "Tổng cộng", S.totalText) : "";
    })));
    filledRows++;
  }
  const end = columnName(columns.length);
  const cols = columns.map((c, i) => {
    const width = c.width !== undefined && c.width > 0 && c.width <= 255 ? c.width : Math.min(Math.max(widest[i]! + 3, 9), 60);
    return `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`;
  });
  const xml = part(
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${end}${out.length}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>${
      cols.join("")}</cols><sheetData>${out.join("")}</sheetData><autoFilter ref="A1:${end}${last}"/><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`);
  return { xml, rows: filledRows };
}

function newExcel(sheets: Sheet[]): { parts: Parts; rows: number[] } {
  if (!sheets.length || sheets.length > MAX_SHEETS) throw invalid(`Cần từ 1 đến ${MAX_SHEETS} trang tính.`);
  const names = new Set<string>();
  let cells = 0;
  for (const s of sheets) {
    if (!s.name.trim() || s.name.length > 31 || /[[\]:*?/\\\x00-\x1f]/.test(s.name) || /^'|'$/.test(s.name) || s.name.toLowerCase() === "history")
      throw invalid(`Tên trang tính "${s.name}" không được Excel nhận: từ 1 đến 31 ký tự, không có [ ] : * ? / \\.`);
    if (names.has(s.name.toLowerCase())) throw invalid(`Hai trang tính trùng tên "${s.name}".`);
    names.add(s.name.toLowerCase());
    cells += (s.rows.length + 2) * s.columns.length;
  }
  if (cells > MAX_CELLS) throw new AioError("TOO_LARGE", `Quá ${MAX_CELLS} ô trong một file. Chia thành nhiều file.`);
  const made = sheets.map(worksheet);
  const parts: Parts = new Map([
    ["[Content_Types].xml", contentTypes([
      ["xl/workbook.xml", "spreadsheetml.sheet.main"], ["xl/styles.xml", "spreadsheetml.styles"],
      ...sheets.map((_, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, "spreadsheetml.worksheet"]),
    ])],
    ["_rels/.rels", relationships([["officeDocument", "xl/workbook.xml"]])],
    ["xl/workbook.xml", part(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${NS_REL}"><bookViews><workbookView/></bookViews><sheets>${
      sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets><definedNames>${
      sheets.map((s, i) => `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${esc(s.name.replaceAll("'", "''"))}'!$A$1:$${columnName(s.columns.length)}$${s.rows.length + 1}</definedName>`).join("")
    }</definedNames></workbook>`)],
    ["xl/_rels/workbook.xml.rels", relationships([
      ...sheets.map((_, i): [string, string] => ["worksheet", `worksheets/sheet${i + 1}.xml`]), ["styles", "styles.xml"],
    ])],
    ["xl/styles.xml", SHEET_STYLES],
    ...made.map((m, i): [string, Buffer] => [`xl/worksheets/sheet${i + 1}.xml`, m.xml]),
  ]);
  return { parts, rows: made.map((m) => m.rows) };
}

// ---------- document_create ----------

/** A name next to `path` that is not taken, to suggest. */
function freeName(ctx: Ctx, ws: Workspace, path: string): string {
  const dot = path.lastIndexOf(".");
  for (let n = 2; n < 100; n++) {
    const next = `${path.slice(0, dot)} (${n})${path.slice(dot)}`;
    if (!locateTarget(ctx, ws, next).exists) return next;
  }
  return "một tên khác";
}

/** What the new bytes must show when read back; throws when they do not. */
type Verify = (data: Buffer, path: string) => string;

function mismatch(what: string): AioError {
  return invalid(`File vừa tạo đọc lại không khớp (${what}), nên đã bỏ. Đây là lỗi của AIO, hãy báo lại.`);
}

function verifyWord(blocks: Block[], ids: Ids): Verify {
  const headingIds = new Set([1, 2, 3, 4, 5, 6].map((n) => ids.get(`heading ${n}`)!));
  const want = {
    headings: blocks.filter((b) => b.kind === "heading").length,
    tables: blocks.filter((b) => b.kind === "table").length,
    rows: blocks.reduce((sum, b) => sum + (b.kind === "table" ? b.rows.length : 0), 0),
  };
  return (data, path) => {
    readDocx(data, path, noCheck);
    const got = { headings: 0, tables: 0, rows: 0 };
    parseXml(openZip(data, path, noCheck).xml("word/document.xml")!, path, noCheck, {
      open(name, raw) {
        if (name === "pStyle" && headingIds.has(attributes(raw)["val"]!)) got.headings++;
        else if (name === "tbl") got.tables++;
        else if (name === "tr") got.rows++;
      },
    });
    for (const key of ["headings", "tables", "rows"] as const) if (got[key] !== want[key]) throw mismatch(`${key}: ${got[key]} thay vì ${want[key]}`);
    return `Đã kiểm: đọc lại file Word, ${got.headings} tiêu đề, ${got.tables} bảng, ${got.rows} dòng bảng, đúng số đã soạn. Chưa mở bằng Word và chưa kiểm cách trình bày.`;
  };
}

function verifyFilled(values: Record<string, string>, used: Map<string, number>): Verify {
  return (data, path) => {
    const text = readDocx(data, path, noCheck).text;
    const inValues = Object.values(values).join("\n");
    const left = [...text.matchAll(FIELD)].filter((m) => !inValues.includes(m[0]));
    if (left.length) throw mismatch(`còn ${left.length} chỗ {{…}}`);
    const places = [...used.values()].reduce((a, b) => a + b, 0);
    return `Đã kiểm: đọc lại file Word, đã thay ${places} chỗ cho ${used.size} trường, không còn {{…}}. Chưa mở bằng Word và chưa kiểm cách trình bày.`;
  };
}

function verifyExcel(sheets: Sheet[], rows: number[]): Verify {
  return (data, path) => {
    const got: number[] = [];
    for (const line of readXlsx(data, path, noCheck).text.split("\n").slice(0, -1)) {
      if (line.startsWith("## ")) got.push(0);
      else got[got.length - 1]!++;
    }
    if (got.length !== sheets.length || got.some((n, i) => n !== rows[i])) throw mismatch(`số dòng ${got.join("/")} thay vì ${rows.join("/")}`);
    const totals = sheets.filter((s) => s.total).length;
    return `Đã kiểm: đọc lại file Excel, ${got.length} trang tính, số dòng có chữ kể cả tiêu đề${totals ? " và dòng tổng" : ""}: ${got.join(", ")}, đúng số đã soạn. Chưa mở bằng Excel.`;
  };
}

function build(ctx: Ctx, content: Content, into: Workspace): { parts: Parts; verify: Verify } {
  if (content.kind === "excel") {
    const made = newExcel(content.sheets);
    return { parts: made.parts, verify: verifyExcel(content.sheets, made.rows) };
  }
  if (content.kind === "word_mau") {
    const template = readTemplate(ctx, content.template, into);
    const made = filled(template.data, template.path, content.values);
    return { parts: made.parts, verify: verifyFilled(content.values, made.used) };
  }
  if (content.kind !== "word") throw invalid("Loại tài liệu không có: chọn word, word_mau hoặc excel.");
  if (content.markdown.length > MAX_MARKDOWN) throw new AioError("TOO_LARGE", `Nội dung dài hơn ${MAX_MARKDOWN} ký tự. Chia thành nhiều file.`);
  if (content.markdown.includes(MASK)) throw invalid(`Nội dung còn chỗ "${MASK}": đó là phần bị che khi đọc, không phải nội dung thật.`);
  if (!content.markdown.trim()) throw invalid("Nội dung đang trống.");
  const blocks = markdownBlocks(content.markdown);
  if (!content.template) return { parts: newWord(blocks), verify: verifyWord(blocks, OWN_IDS) };
  const template = readTemplate(ctx, content.template, into);
  const made = fromTemplate(template.data, template.path, blocks);
  return { parts: made.parts, verify: verifyWord(blocks, made.ids) };
}

export function documentCreate(ctx: Ctx, input: { op_id?: string; workspace: string; path: string; content: Content; work_id?: string }): ChangeResult {
  let verify: Verify;
  return commit(ctx, {
    tool: "document_create",
    input,
    plan: (): Step[] => {
      const ws = findWorkspace(ctx, input.workspace, "sua");
      const target = locateTarget(ctx, ws, input.path);
      const path = target.segments.join("/");
      requireWrite(ctx, ws, target.segments, "tao");
      const ending = input.content.kind === "excel" ? ".xlsx" : ".docx";
      if (!path.toLowerCase().endsWith(ending)) throw invalid(`Tên file phải kết thúc bằng ${ending}.`);
      if (target.exists) throw invalid(`"${path}" đã có, không ghi đè. Dùng tên khác, ví dụ "${freeName(ctx, ws, path)}".`);
      const made = build(ctx, input.content, ws);
      verify = made.verify;
      const data = writeZip(made.parts, ctx.now());
      if (data.length > MAX_FILE_BYTES) throw new AioError("TOO_LARGE", `File tạo ra lớn hơn ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
      return [{ workspace: ws, asked: input.path, path, root: target.root, full: target.full, action: "tao", before: null, after: data }];
    },
    check: (steps) => verify(readFileSync(steps[0]!.full), steps[0]!.path),
  });
}
