import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { createCanvas } from "@napi-rs/canvas";
import { fileRead, workspaceInspect } from "../src/adapters/files.ts";
import { recogniser } from "../src/adapters/ocr.ts";
import { readPdf } from "../src/adapters/pdf.ts";
import { makeCtx } from "./helpers.ts";

const TESSDATA = fileURLToPath(new URL("../data/tessdata/vie.traineddata", import.meta.url));
const ready = existsSync(TESSDATA) && recogniser(null, () => 1) !== null;
const skip = ready ? false : "máy này chưa cài Tesseract kèm tiếng Việt";

const made: string[] = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 3 })));
function fixture(files: Record<string, Buffer | string>, hidden: string[] = []) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "aio-ocr-")));
  made.push(home);
  const root = join(home, "w");
  mkdirSync(root);
  for (const [name, data] of Object.entries(files)) writeFileSync(join(root, name), data);
  const ctx = makeCtx({ path: join(home, "aio.db"), workspaces: [{ name: "w", path: root, rights: ["doc"], label: "noi_bo", hidden }] as never });
  after(() => ctx.db.close());
  return { ctx, home, root };
}
type F = ReturnType<typeof fixture>;
const all = (f: F, path: string, member?: string) => fileRead(f.ctx, { files: [{ workspace: "w", path, ...(member ? { member } : {}) }] });
const refused = (f: F, path: string, code: string, message: RegExp, member?: string) => assert.throws(() => all(f, path, member), { code, message });

/** A picture of some lines of text, as a scanner would give. */
function picture(lines: string[], type: "image/png" | "image/jpeg" = "image/png"): Buffer {
  const canvas = createCanvas(1240, 900);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, 1240, 900);
  ctx.fillStyle = "#000";
  ctx.font = "40px 'Times New Roman'";
  lines.forEach((line, i) => ctx.fillText(line, 90, 120 + i * 70));
  return canvas.toBuffer(type as "image/png");
}

/** One JPEG per page and nothing else: a scan. */
function scan(pages: Buffer[]): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n")];
  const at: number[] = [];
  let size = parts[0]!.length;
  const object = (n: number, ...body: (string | Buffer)[]) => {
    at[n] = size;
    const bytes = Buffer.concat([`${n} 0 obj\n`, ...body, "\nendobj\n"].map((b) => Buffer.from(b as string)));
    parts.push(bytes);
    size += bytes.length;
  };
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(" ")}] >>`);
  pages.forEach((jpeg, i) => {
    const n = 3 + i * 3;
    const draw = "q 595 0 0 432 0 200 cm /I Do Q";
    object(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${n + 1} 0 R /Resources << /XObject << /I ${n + 2} 0 R >> >> >>`);
    object(n + 1, `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    object(n + 2, `<< /Type /XObject /Subtype /Image /Width 1240 /Height 900 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`, jpeg, "\nendstream");
  });
  const count = at.length;
  parts.push(Buffer.from(`xref\n0 ${count}\n0000000000 65535 f \n${at.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** A zip of stored files. */
function zip(files: Record<string, Buffer | string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content as string);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(data.length, 14);
    fields.writeUInt32LE(data.length, 18);
    fields.writeUInt16LE(Buffer.byteLength(name), 22);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    fields.copy(head, 6);
    head.writeUInt32LE(offset, 42);
    central.push(head, Buffer.from(name));
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), fields, Buffer.from(name), data]);
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// ---------- pictures and scans ----------

test("a scan is read page by page, says so, and is kept for the next call", { skip }, () => {
  const file = scan([picture(["Biên bản khảo sát", "Số lượng 120 người"], "image/jpeg"), picture([], "image/jpeg"), picture(["Điều khoản thanh toán"], "image/jpeg")]);
  const f = fixture({ "quet.pdf": file });
  const r = all(f, "quet.pdf");
  const text = r.files[0]!.text;
  assert.match(text, /--- trang 1 \(nhận chữ từ ảnh\) ---\nBiên bản khảo sát\nSố lượng 120 người\n--- trang 2 .*---\n--- trang 3 .*---\nĐiều khoản thanh toán\n$/);
  assert.equal(r.files[0]!.next_line, undefined);
  assert.equal(r.omitted_count, 0);
  assert.match(r.omitted_reason.join("\n"), /3 trang quét.*đối chiếu bản gốc[^]*trang 2 không nhận ra chữ nào/);
  assert.doesNotMatch(r.omitted_reason.join("\n"), /chỉ lấy lớp chữ/);

  const [kept] = readdirSync(join(f.home, "ocr"));
  assert.match(kept!, /^ocr_[0-9a-f]{64}\.json$/);
  // Read again from what was kept: with no time left nothing new could be recognised.
  const again = recogniser(join(f.home, "ocr"), () => 0)!("pdf", file, [1, 2, 3]);
  assert.deepEqual([again.done.size, again.pending], [3, []]);
});

test("pages there was no time for come with the next call, and line numbers do not move", () => {
  const file = scan([picture(["a"], "image/jpeg"), picture(["b"], "image/jpeg"), picture(["c"], "image/jpeg")]);
  const with_ = (n: number) => readPdf(file, "x.pdf", 15_000, undefined, (_k, _d, pages) =>
    ({ done: new Map(pages.slice(0, n).map((p) => [p, `chữ ${p}`])), pending: pages.slice(n), failed: [] }));
  const one = with_(1);
  assert.deepEqual([one.more, one.cut], [true, 2]);
  assert.match(one.notes.join(), /tới trang 1\/3.*next_line/);
  const three = with_(3);
  assert.equal(three.more, undefined);
  assert.ok(three.text.startsWith(one.text));
});

test("kept text cannot be reached through any workspace", () => {
  const name = `ocr_${"a".repeat(64)}.json`;
  const f = fixture({ [name]: '{"v":1,"pages":{"1":"chữ của khách"}}' });
  refused(f, name, "SECRET_FILE", /bí mật/);
  assert.deepEqual(workspaceInspect(f.ctx, { workspace: "w", query: "khách" }).matches, []);
});

test("a photo gives its text; broken pictures and pictures without text say so", { skip }, () => {
  const f = fixture({ "anh.jpg": picture(["Kiểm tra chất lượng", "mật khẩu: hunter2abc"], "image/jpeg"), "trang.png": picture([]), "hong.png": Buffer.from("\x89PNG\r\n\x1a\nrác", "latin1") });
  const r = all(f, "anh.jpg");
  assert.equal(r.files[0]!.kind, "image");
  assert.match(r.files[0]!.text, /Kiểm tra chất lượng/);
  assert.doesNotMatch(r.files[0]!.text, /hunter2abc/);
  assert.match(all(f, "trang.png").omitted_reason.join(), /không nhận ra chữ nào/);
  refused(f, "hong.png", "INVALID", /ảnh hỏng/);
  assert.match(workspaceInspect(f.ctx, { workspace: "w", query: "chất lượng" }).omitted_reason.join(), /ảnh: chưa tìm/);
});

test("without Tesseract a picture is refused with what is missing", () => {
  const before = process.env.AIO_OCR;
  process.env.AIO_OCR = "off";
  try {
    refused(fixture({ "a.png": picture(["a"]) }), "a.png", "INVALID", /chưa cài bộ nhận chữ/);
  } finally {
    if (before === undefined) delete process.env.AIO_OCR;
    else process.env.AIO_OCR = before;
  }
});

// ---------- zip and wrong extensions ----------

test("zip: one file is opened, several are listed and chosen by name", () => {
  const f = fixture({
    "mot.zip": zip({ "a/ghi.txt": "chữ bên trong\n" }), "hop-dong.pdf": zip({ "trong.zip": zip({ "ghi.md": "lồng hai lớp\n" }) }),
    "nhieu.zip": zip({ "a.txt": "một\n", "thu/b.txt": "hai\n", "thu/": "", ".env": "KEY=1", "rieng/c.txt": "ba" }), "thuong.txt": "x",
  }, ["rieng"]);
  assert.equal(all(f, "mot.zip").files[0]!.text, "chữ bên trong\n");
  const nested = all(f, "hop-dong.pdf");
  assert.equal(nested.files[0]!.text, "lồng hai lớp\n");
  assert.match(nested.omitted_reason.join(), /đuôi \.pdf nhưng bên trong là gói nén ZIP/);
  const list = all(f, "nhieu.zip");
  assert.deepEqual([list.files[0]!.kind, list.files[0]!.text], ["zip", "a.txt\nthu/b.txt\n"]);
  assert.match(list.omitted_reason.join(), /2 tệp trong gói thuộc nhóm bí mật/);
  assert.equal(all(f, "nhieu.zip", "thu/b.txt").files[0]!.text, "hai\n");
  for (const name of [".env", "rieng/c.txt", "khong-co.txt"]) refused(f, "nhieu.zip", "NOT_FOUND", /không có tệp/, name);
  refused(f, "thuong.txt", "INVALID", /không phải gói nén/, "a");
});

test("zip: a chain of zips ends", () => {
  let inner = zip({ "x.txt": "đáy" });
  for (let i = 0; i < 8; i++) inner = zip({ "x.zip": inner });
  refused(fixture({ "sau.zip": inner }), "sau.zip", "INVALID", /lồng nhau/);
});

test("a picture named .pdf is read as a picture", { skip }, () => {
  const r = all(fixture({ "a.pdf": picture(["Phiếu xuất kho"]) }), "a.pdf");
  assert.match(r.files[0]!.text, /Phiếu xuất kho/);
  assert.match(r.omitted_reason.join(), /bên trong là PNG/);
});

// ---------- .xls ----------

const u16 = (...n: number[]) => { const b = Buffer.alloc(n.length * 2); n.forEach((v, i) => b.writeUInt16LE(v & 0xffff, i * 2)); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const f64 = (n: number) => { const b = Buffer.alloc(8); b.writeDoubleLE(n); return b; };
const rec = (id: number, ...body: Buffer[]) => { const b = Buffer.concat(body); return Buffer.concat([u16(id, b.length), b]); };
const wide = (s: string) => Buffer.concat([u16(s.length), Buffer.from([1]), Buffer.from(s, "utf16le")]);

/** A compound file with one stream, long enough to live in ordinary sectors. */
function compound(stream: Buffer, name = "Workbook"): Buffer {
  const body = Buffer.concat([stream, Buffer.alloc(Math.max(4096, Math.ceil(stream.length / 512) * 512) - stream.length)]);
  const n = body.length / 512;
  const head = Buffer.alloc(512, 0xff);
  head.fill(0, 0, 76);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(head);
  u16(0x3e, 3, 0xfffe, 9, 6).copy(head, 24);
  head.writeUInt32LE(1, 44); head.writeUInt32LE(1, 48); head.writeUInt32LE(4096, 56);
  head.writeUInt32LE(0xfffffffe, 60); head.writeUInt32LE(0xfffffffe, 68);
  head.writeUInt32LE(0, 76);
  const fat = Buffer.alloc(512, 0xff);
  fat.writeUInt32LE(0xfffffffd, 0); fat.writeUInt32LE(0xfffffffe, 4);
  for (let i = 0; i < n; i++) fat.writeUInt32LE(i === n - 1 ? 0xfffffffe : i + 3, (i + 2) * 4);
  const directory = Buffer.alloc(512);
  const entry = (at: number, title: string, type: number, child: number, start: number, size: number) => {
    directory.write(title, at, "utf16le"); directory.writeUInt16LE(title.length * 2 + 2, at + 64); directory[at + 66] = type;
    directory.writeUInt32LE(0xffffffff, at + 68); directory.writeUInt32LE(0xffffffff, at + 72); directory.writeUInt32LE(child, at + 76);
    directory.writeUInt32LE(start, at + 116); directory.writeUInt32LE(size, at + 120);
  };
  entry(0, "Root Entry", 5, 1, 0xfffffffe, 0);
  entry(128, name, 2, 0xffffffff, 2, body.length);
  return Buffer.concat([head, fat, directory, body]);
}

const BOF = rec(0x809, u16(0x600, 5, 0, 0), u32(0), u32(0));
const EOF = rec(0x0a);
const at = (row: number, column: number, style = 0) => u16(row, column, style);
function workbook(cells: Buffer[], strings: Buffer[] = [], extra: Buffer[] = []): Buffer {
  const globals = (offset: number) => Buffer.concat([BOF, ...extra, rec(0xe0, u16(0, 0), Buffer.alloc(16)), rec(0xe0, u16(0, 14), Buffer.alloc(16)),
    rec(0x85, u32(offset), Buffer.from([0, 0, 4, 1]), Buffer.from("Kho1", "utf16le")), ...strings, EOF]);
  return Buffer.concat([globals(globals(0).length), BOF, ...cells, EOF]);
}

test("xls: text, numbers, dates, formulas and strings split over records", () => {
  const long = "đ".repeat(20);
  const head = Buffer.concat([u32(2), u32(2), wide("Tên hàng"), u16(20), Buffer.from([1]), Buffer.from(long.slice(0, 5), "utf16le")]);
  const strings = [rec(0xfc, head), rec(0x3c, Buffer.from([1]), Buffer.from(long.slice(5), "utf16le"))];
  const f = fixture({ "a.xls": compound(workbook([
    rec(0xfd, at(0, 0), u32(0)), rec(0xfd, at(0, 1), u32(1)),
    rec(0x203, at(1, 0), f64(12.5)), rec(0x27e, at(1, 1), u32((-7 << 2) | 2)), rec(0x27e, at(1, 2), u32((1234 << 2) | 3)), rec(0x203, at(1, 3, 1), f64(46014)),
    rec(0xbd, u16(2, 1), u16(0), u32((5 << 2) | 2), u16(0), u32((6 << 2) | 2), u16(2)),
    rec(0x06, at(3, 0), f64(99), Buffer.alloc(8)), rec(0x06, at(3, 1), Buffer.from([0, 0, 0, 0, 0, 0, 0xff, 0xff]), Buffer.alloc(8)), rec(0x207, wide("kết quả")),
    rec(0x205, at(4, 0), Buffer.from([1, 0])), rec(0x205, at(4, 1), Buffer.from([7, 1])),
  ], strings)) });
  const r = all(f, "a.xls");
  assert.equal(r.files[0]!.kind, "xls");
  assert.deepEqual(r.files[0]!.text.trimEnd().split("\n"),
    ["## Kho1", `A1: Tên hàng | ${long}`, "A2: 12.5 | -7 | 12.34 | 2025-12-23", "B3: 5 | 6", "A4: 99 | kết quả", "A5: TRUE | #DIV/0!"]);
  assert.match(r.omitted_reason.join(), /công thức/);
  assert.equal(workspaceInspect(f.ctx, { workspace: "w", query: "kết quả" }).matches!.length, 1);
});

test("xls: a password, a workbook without its stream, and damaged files are refused quickly", () => {
  const good = compound(workbook([rec(0x203, at(0, 0), f64(1))]));
  const loop = Buffer.from(good);
  loop.writeUInt32LE(2, 512 + 3 * 4); // sector 3 points back to 2
  const f = fixture({
    "khoa.xls": compound(workbook([], [], [rec(0x2f, u16(0))])), "khac.xls": compound(Buffer.alloc(5000), "WordDocument"),
    "vong.xls": loop, "cut.xls": good.subarray(0, 1400), "chuoi.xls": compound(workbook([rec(0xfd, at(0, 0), u32(9))])),
    "dem.xls": compound(workbook([], [rec(0xfc, u32(0xffffffff), u32(0xffffffff))])), "cu.xlsx": good,
  });
  refused(f, "khoa.xls", "INVALID", /mật khẩu/);
  refused(f, "khac.xls", "INVALID", /thiếu phần workbook/);
  for (const name of ["vong.xls", "cut.xls", "chuoi.xls", "dem.xls"]) refused(f, name, "INVALID", /hỏng/);
  assert.equal(all(f, "cu.xlsx").files[0]!.text, "## Kho1\nA1: 1\n");
});
