// Text of an old .xls workbook (Excel 97 to 2003): a compound file holding a stream of records.
// Every offset comes from the file, so reads outside the buffer end as "damaged" and every chain is
// bounded by the number of sectors.
import { AioError } from "../core/errors.ts";
import { type Cell, type Check, damaged, dateText, type Extracted, formatOf, invalid, MAX_CELLS, MAX_CHARS, type NumberFormat, rowLine } from "./office.ts";

const END = 0xfffffffa; // this and above are markers, not sectors
const ERRORS: Record<number, string> = { 0: "#NULL!", 7: "#DIV/0!", 15: "#VALUE!", 23: "#REF!", 29: "#NAME?", 36: "#NUM!", 42: "#N/A" };

/** The workbook stream of a compound file, or null when it has none. */
function workbookStream(data: Buffer, check: Check): Buffer | null {
  const size = 1 << data.readUInt16LE(30);
  const small = 1 << data.readUInt16LE(32);
  if ((size !== 512 && size !== 4096) || small !== 64) throw new RangeError();
  const count = Math.ceil(data.length / size);
  const sector = (n: number): Buffer => {
    if (n >= count) throw new RangeError();
    return data.subarray((n + 1) * size, (n + 2) * size);
  };
  const chain = (start: number, table: number[]): number[] => {
    const out: number[] = [];
    for (let n = start; n < END; n = table[n] ?? END) {
      if (out.push(n) > count * (size / small)) throw new RangeError();
      if ((out.length & 1023) === 0) check();
    }
    return out;
  };
  const numbers = (b: Buffer): number[] => Array.from({ length: b.length >> 2 }, (_, i) => b.readUInt32LE(i * 4));

  const fatSectors = numbers(data.subarray(76, 512));
  for (let next = data.readUInt32LE(68), n = 0; next < END; n++) {
    if (n > count) throw new RangeError();
    const more = numbers(sector(next));
    next = more.pop() ?? END;
    fatSectors.push(...more);
  }
  const fat = fatSectors.filter((n) => n < END).slice(0, count).flatMap((n) => numbers(sector(n)));
  const join = (start: number) => Buffer.concat(chain(start, fat).map(sector));

  const directory = join(data.readUInt32LE(48));
  const entry = (n: number) => directory.subarray(n * 128, n * 128 + 128);
  const root = entry(0);
  // Only the top level: a workbook embedded in this one has a stream of the same name further down.
  const seen = new Set<number>();
  const todo = [root.readUInt32LE(76)];
  let found: Buffer | undefined;
  while (todo.length) {
    const n = todo.pop()!;
    if (n >= END || seen.has(n)) continue;
    seen.add(n);
    const e = entry(n);
    const name = e.toString("utf16le", 0, Math.max(0, Math.min(64, e.readUInt16LE(64)) - 2)).toLowerCase();
    if (e[66] === 2 && (name === "workbook" || (name === "book" && !found))) found = e;
    todo.push(e.readUInt32LE(68), e.readUInt32LE(72));
  }
  if (!found) return null;
  const start = found.readUInt32LE(116);
  const length = found.readUInt32LE(120);
  if (length >= data.readUInt32LE(56)) return join(start).subarray(0, length);
  const mini = join(root.readUInt32LE(116));
  const miniFat = numbers(join(data.readUInt32LE(60)));
  return Buffer.concat(chain(start, miniFat).map((n) => mini.subarray(n * small, (n + 1) * small))).subarray(0, length);
}

/** Reads text that may run over into following CONTINUE records, where a new width byte appears. */
class Text {
  private part = 0;
  private at = 0;
  private readonly parts: Buffer[];
  constructor(parts: Buffer[], at = 0) {
    this.parts = parts;
    this.at = at;
  }
  private need(): void {
    while (this.at >= this.parts[this.part]!.length) {
      if (++this.part >= this.parts.length) throw new RangeError();
      this.at = 0;
    }
  }
  byte(): number {
    this.need();
    return this.parts[this.part]![this.at++]!;
  }
  u16 = (): number => this.byte() | (this.byte() << 8);
  u32 = (): number => (this.u16() | (this.u16() << 16)) >>> 0;
  private skip(n: number): void {
    while (n > 0) {
      this.need();
      const step = Math.min(n, this.parts[this.part]!.length - this.at);
      this.at += step;
      n -= step;
    }
  }
  string(length: number): string {
    const flags = this.byte();
    const runs = flags & 8 ? this.u16() : 0;
    const extra = flags & 4 ? this.u32() : 0;
    let wide = flags & 1;
    let out = "";
    while (length > 0) {
      if (this.at >= this.parts[this.part]!.length) {
        this.need();
        wide = this.byte() & 1;
      }
      const b = this.parts[this.part]!;
      const n = Math.min(length, wide ? (b.length - this.at) >> 1 : b.length - this.at);
      if (n <= 0) throw new RangeError();
      const end = this.at + n * (wide ? 2 : 1);
      out += b.toString(wide ? "utf16le" : "latin1", this.at, end);
      this.at = end;
      length -= n;
    }
    this.skip(runs * 4 + extra);
    return out;
  }
}

const rk = (raw: number): number => {
  let n: number;
  if (raw & 2) n = raw >> 2;
  else {
    const b = Buffer.alloc(8);
    b.writeUInt32LE((raw & 0xfffffffc) >>> 0, 4);
    n = b.readDoubleLE(0);
  }
  return raw & 1 ? n / 100 : n;
};

function parse(data: Buffer, path: string, check: Check): Extracted {
  const book = workbookStream(data, check);
  if (!book) throw invalid(path, "không phải file Excel: thiếu phần workbook");
  if (book.readUInt16LE(0) !== 0x809 || book.readUInt16LE(4) !== 0x600)
    throw invalid(path, "Excel đời rất cũ (trước 97). Mở rồi lưu lại thành .xlsx");

  let steps = 0;
  /** Records from `at` to the end of this substream; `nested` is above 0 inside an embedded chart. */
  function* records(at: number): Generator<{ id: number; body: Buffer; rest: () => Buffer[]; nested: number }> {
    for (let depth = 0; at + 4 <= book!.length; ) {
      if ((++steps & 1023) === 0) check();
      const id = book!.readUInt16LE(at);
      const end = at + 4 + book!.readUInt16LE(at + 2);
      const body = book!.subarray(at + 4, end);
      if (id === 0x809) depth++;
      const next = end;
      yield {
        id, body, nested: depth - 1,
        rest: () => {
          const parts = [body];
          for (let n = next; n + 4 <= book!.length && book!.readUInt16LE(n) === 0x3c; n += 4 + book!.readUInt16LE(n + 2))
            parts.push(book!.subarray(n + 4, n + 4 + book!.readUInt16LE(n + 2)));
          return parts;
        },
      };
      if (id === 0x0a && --depth <= 0) return;
      at = end;
    }
  }

  let from1904 = false;
  const codes = new Map<number, string>();
  const styles: number[] = [];
  const sheets: { at: number; name: string; hidden: boolean; table: boolean }[] = [];
  let strings: string[] = [];
  for (const { id, body, rest } of records(0)) {
    if (id === 0x2f) throw invalid(path, "file được đặt mật khẩu. Bỏ mật khẩu rồi lưu lại");
    if (id === 0x22) from1904 = body.readUInt16LE(0) === 1;
    else if (id === 0x41e) codes.set(body.readUInt16LE(0), new Text([body], 4).string(body.readUInt16LE(2)));
    else if (id === 0xe0) styles.push(body.readUInt16LE(2));
    else if (id === 0x85) sheets.push({ at: body.readUInt32LE(0), hidden: (body[4]! & 3) !== 0, table: body[5] === 0, name: new Text([body], 7).string(body[6]!) });
    else if (id === 0xfc) {
      const text = new Text(rest(), 4);
      const count = text.u32();
      for (let i = 0; i < count; i++) {
        if ((i & 255) === 0) check();
        strings.push(text.string(text.u16()));
      }
    }
  }
  const formats = styles.map((n): NumberFormat => formatOf(n, codes.get(n)));

  const lines: string[] = [];
  const seen = new Set<string>();
  let cells = 0;
  let size = 0;
  let unread = 0;
  const push = (line: string): boolean => {
    if ((size += line.length + 1) > MAX_CHARS) seen.add("cut");
    else lines.push(line);
    return !seen.has("cut");
  };
  for (const sheet of sheets) {
    if (seen.has("cut")) break;
    if (!sheet.table) {
      unread++;
      continue;
    }
    push(`## ${sheet.name}${sheet.hidden ? " (ẩn)" : ""}`);
    const rows = new Map<number, Cell[]>();
    const put = (row: number, column: number, value: string): void => {
      value = value.replace(/[\r\n\t]+/g, " ");
      if (value === "") return;
      let row_ = rows.get(row);
      if (!row_) rows.set(row, (row_ = []));
      row_.push({ column: column + 1, value });
    };
    const number = (style: number, n: number): string => {
      const format = formats[style] ?? "number";
      return (format !== "number" && dateText(n, format, from1904)) || String(n);
    };
    const truth = (value: number, error: number): string => (error ? (ERRORS[value] ?? "#N/A") : value ? "TRUE" : "FALSE");
    /** A formula whose text follows in the next STRING record. */
    let waiting: { row: number; column: number } | undefined;
    for (const { id, body, rest, nested } of records(sheet.at)) {
      if (id === 0x5d || id === 0xec) seen.add("drawings");
      if (nested > 0) continue;
      if (id === 0x208) {
        if (body[12]! & 0x20) seen.add("hiddenRows");
        continue;
      }
      if (id === 0x7d) {
        if (body[8]! & 1) seen.add("hiddenRows");
        continue;
      }
      if (id === 0x207 && waiting) {
        put(waiting.row, waiting.column, new Text(rest(), 2).string(body.readUInt16LE(0)));
        waiting = undefined;
        continue;
      }
      if (![0xfd, 0x203, 0x27e, 0xbd, 0x06, 0x204, 0x205].includes(id)) continue;
      if ((cells += id === 0xbd ? body.length / 6 : 1) > MAX_CELLS) {
        seen.add("cut");
        break;
      }
      const row = body.readUInt16LE(0) + 1;
      const column = body.readUInt16LE(2);
      const style = id === 0xbd ? 0 : body.readUInt16LE(4);
      if (id === 0xfd) {
        const shared = strings[body.readUInt32LE(6)];
        if (shared === undefined) throw new RangeError();
        put(row, column, shared);
      } else if (id === 0x203) put(row, column, number(style, body.readDoubleLE(6)));
      else if (id === 0x27e) put(row, column, number(style, rk(body.readInt32LE(6))));
      else if (id === 0xbd) for (let at = 4, c = column; at + 8 <= body.length; at += 6, c++) put(row, c, number(body.readUInt16LE(at), rk(body.readInt32LE(at + 2))));
      else if (id === 0x204) put(row, column, new Text(rest(), 8).string(body.readUInt16LE(6)));
      else if (id === 0x205) put(row, column, truth(body[6]!, body[7]!));
      else {
        seen.add("formulas");
        if (body.readUInt16LE(12) !== 0xffff) put(row, column, number(style, body.readDoubleLE(6)));
        else if (body[6] === 0) waiting = { row, column };
        else if (body[6] !== 3) put(row, column, truth(body[8]!, Number(body[6] === 2)));
      }
    }
    for (const [row, values] of [...rows].sort((a, b) => a[0] - b[0]))
      if (!push(rowLine(row, values.sort((a, b) => a.column - b.column)))) break;
  }

  const notes = ["số giữ nguyên như lưu trong file (không áp định dạng %, tiền tệ, làm tròn); ngày giờ đổi sang YYYY-MM-DD"];
  if (seen.has("formulas")) notes.push("công thức: lấy giá trị đã lưu lần cuối, không tính lại");
  if (seen.has("hiddenRows")) notes.push("hàng và cột ẩn vẫn được lấy");
  if (seen.has("drawings")) notes.push("biểu đồ, hình ảnh và ghi chú ô không có");
  if (unread) notes.push(`${unread} trang tính kiểu biểu đồ hoặc macro không được lấy`);
  if (seen.has("cut")) notes.push(`quá dài: dừng sau ${MAX_CELLS} ô hoặc ${MAX_CHARS / 1024 / 1024} triệu chữ, phần sau không lấy`);
  return { kind: "xls", text: lines.map((l) => `${l}\n`).join(""), notes, cut: (seen.has("cut") ? 1 : 0) + unread, work: data.length };
}

export function readXls(data: Buffer, path: string, check: Check): Extracted {
  try {
    return parse(data, path, check);
  } catch (e) {
    if (e instanceof RangeError || (e instanceof TypeError && !(e instanceof AioError))) throw damaged(path);
    throw e;
  }
}
