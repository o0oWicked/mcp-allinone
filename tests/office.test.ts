import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { fileHash, fileRead, workspaceInspect } from "../src/adapters/files.ts";
import { readDocx } from "../src/adapters/office.ts";
import { readPdf } from "../src/adapters/pdf.ts";
import { sha256 } from "../src/core/db.ts";
import { as, makeCtx, PHONE } from "./helpers.ts";

// Scans say what they are here; ocr.test.ts reads them.
process.env.AIO_OCR = "off";

// ---------- files built by hand ----------

function zip(parts: Record<string, string | Buffer>, o: { store?: boolean; flags?: number; declared?: number } = {}): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(parts)) {
    const data = Buffer.from(content);
    const packed = o.store ? data : deflateRawSync(data);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(o.flags ?? 0, 2);
    fields.writeUInt16LE(o.store ? 0 : 8, 4);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(packed.length, 14);
    fields.writeUInt32LE(o.declared ?? data.length, 18);
    fields.writeUInt16LE(Buffer.byteLength(name), 22);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    fields.copy(head, 6);
    head.writeUInt32LE(offset, 42);
    central.push(head, Buffer.from(name));
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), fields, Buffer.from(name), packed]);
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

const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}`;
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const p = (text: string, pPr = "") => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${run(text)}</w:p>`;
const style = (id: string) => `<w:pStyle w:val="${id}"/>`;
const listItem = (level: number) => `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="3"/></w:numPr>`;
const cell = (...inside: string[]) => `<w:tc><w:tcPr/>${inside.join("")}</w:tc>`;
const docx = (body: string, extra: Record<string, string> = {}) =>
  zip({ "word/document.xml": xml(`<w:document ${W}><w:body>${body}</w:body></w:document>`), ...extra });

interface Sheet { name: string; rows: string; state?: string }
function xlsx(sheets: Sheet[], extra: Record<string, string> = {}, date1904 = false): Buffer {
  const parts: Record<string, string> = {
    "xl/workbook.xml": xml(`<workbook xmlns:r="x"><workbookPr${date1904 ? ' date1904="1"' : ""}/><sheets>${sheets
      .map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ""} r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": xml(`<Relationships>${sheets
      .map((_, i) => `<Relationship Id="rId${i + 1}" Type="t" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`),
    ...extra,
  };
  sheets.forEach((s, i) => (parts[`xl/worksheets/sheet${i + 1}.xml`] = xml(`<worksheet><sheetData>${s.rows}</sheetData></worksheet>`)));
  return zip(parts);
}
const text = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
const num = (ref: string, value: number | string, s = 0) => `<c r="${ref}" s="${s}"><v>${value}</v></c>`;
const row = (r: number, ...cells: string[]) => `<row r="${r}">${cells.join("")}</row>`;

function pdf(pages: string[], o: { encrypt?: boolean } = {}): Buffer {
  const stream = (s: string) => `<< /Length ${s.length} >>\nstream\n${s}\nendstream`;
  // Codes 1 and 2 are mapped to Vietnamese letters; every other code is itself.
  const cmap = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /T def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange "
    + "2 beginbfchar <01> <0110> <02> <1EA1> endbfchar 1 beginbfrange <20> <7E> <0020> endbfrange endcmap end end";
  const font = 3 + pages.length * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    ...pages.flatMap((content, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`,
      stream(content),
    ]),
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 0 /LastChar 127 /Widths [${"500 ".repeat(128)}] /ToUnicode ${font + 1} 0 R >>`,
    stream(cmap),
    ...(o.encrypt ? [`<< /Filter /Standard /V 1 /R 2 /P -4 /O <${"11".repeat(32)}> /U <${"22".repeat(32)}> >>`] : []),
  ];
  let out = "%PDF-1.4\n";
  const at: number[] = [];
  objects.forEach((body, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const start = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((a) => `${String(a).padStart(10, "0")} 00000 n \n`).join("")}`;
  const lock = o.encrypt ? ` /Encrypt ${objects.length} 0 R /ID [<${"ab".repeat(16)}> <${"ab".repeat(16)}>]` : "";
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${lock} >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
const line = (y: number, s: string) => `BT /F1 12 Tf 72 ${y} Td (${s}) Tj ET`;

// ---------- harness ----------

const temps: string[] = [];
after(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});
function fixture(files: Record<string, string | Buffer>) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "aio-office-")));
  temps.push(root);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
  return { root, ctx: makeCtx({ workspaces: [{ name: "w", path: root, rights: ["doc"], label: "noi_bo" }] }) };
}
type F = ReturnType<typeof fixture>;
const readAll = (f: F, path: string, extra: { from_line?: number; to_line?: number } = {}) =>
  fileRead(f.ctx, { files: [{ workspace: "w", path, ...extra }] });
const read = (f: F, path: string) => readAll(f, path).files[0]!;
const lines = (f: F, path: string) => read(f, path).text.split("\n").slice(0, -1);
const reasons = (f: F, path: string) => readAll(f, path).omitted_reason.join(" | ");
function refused(f: F, path: string, code: string, message: RegExp): void {
  assert.throws(() => read(f, path), (e: Error & { code: string }) => {
    assert.equal(e.code, code, `${path}: ${e.message}`);
    assert.match(e.message, message, path);
    assert.ok(!e.message.includes(f.root), "no absolute path");
    return true;
  }, path);
}
function quickly(ms: number, work: () => void): void {
  const started = performance.now();
  work();
  const took = Math.round(performance.now() - started);
  assert.ok(took < ms, `took ${took} ms`);
}

// ---------- Word ----------

const styles = xml(`<w:styles ${W}>
  <w:style w:type="paragraph" w:styleId="u1"><w:name w:val="heading 1"/></w:style>
  <w:style w:type="paragraph" w:styleId="u2"><w:name w:val="heading 2"/></w:style>
  <w:style w:type="paragraph" w:styleId="mine"><w:name w:val="Muc rieng"/><w:basedOn w:val="u2"/></w:style>
  <w:style w:type="paragraph" w:styleId="bullet"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
</w:styles>`);

test("docx: headings, lists, tables, footnotes and headers once, Vietnamese intact", () => {
  const body = [
    p("BIÊN BẢN HỌP", style("u1")),
    p("Phần một", style("mine")),
    p("Mức ba theo outline", '<w:outlineLvl w:val="2"/>'),
    p("Đại biểu A", listItem(0)),
    p("Ý kiến con", listItem(1)),
    p("Gạch đầu dòng", style("bullet")),
    `<w:p>${run("Chốt ngày")}<w:r><w:footnoteReference w:id="2"/></w:r></w:p>`,
    `<w:tbl><w:tr>${cell(p("Việc"))}${cell(p("Người"), p("phụ trách"))}</w:tr><w:tr>${cell(p("Gửi báo cáo"))}${cell("<w:p/>")}</w:tr></w:tbl>`,
    `<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="100"/></w:tabs></w:pPr>${run("a &amp; b &lt;c&gt; &#272;")}<w:r><w:tab/><w:t>sau tab</w:t><w:br/><w:t>dòng hai</w:t></w:r></w:p>`,
    `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="x"><w:t>trong khung</w:t></mc:Choice><mc:Fallback><w:t>bản sao</w:t></mc:Fallback></mc:AlternateContent></w:r></w:p>`,
    `<w:p><w:r><w:instrText> PAGE \\* MERGEFORMAT </w:instrText></w:r></w:p>`,
    "<w:sectPr/>",
  ].join("");
  const header = xml(`<w:hdr ${W}>${p("CÔNG TY MẪU")}</w:hdr>`);
  const footnotes = xml(`<w:footnotes ${W}><w:footnote w:type="separator" w:id="0">${p("---")}</w:footnote><w:footnote w:id="2">${p("Theo lịch cũ")}</w:footnote></w:footnotes>`);
  const bytes = docx(body, {
    "word/styles.xml": styles, "word/header1.xml": header, "word/header2.xml": header,
    "word/footer1.xml": xml(`<w:ftr ${W}>${p("Lưu hành nội bộ")}</w:ftr>`), "word/footnotes.xml": footnotes,
  });
  const f = fixture({ "hop.docx": bytes });
  const r = read(f, "hop.docx");
  assert.equal(r.kind, "docx");
  assert.equal(r.hash, sha256(bytes));
  assert.deepEqual(lines(f, "hop.docx"), [
    "[Đầu trang] CÔNG TY MẪU",
    "# BIÊN BẢN HỌP",
    "## Phần một",
    "### Mức ba theo outline",
    "- Đại biểu A",
    "  - Ý kiến con",
    "- Gạch đầu dòng",
    "Chốt ngày[^2]",
    "Việc | Người phụ trách",
    "Gửi báo cáo | ",
    "a & b <c> Đ\tsau tab",
    "dòng hai",
    "trong khung",
    "[^2]: Theo lịch cũ",
    "[Chân trang] Lưu hành nội bộ",
  ]);
  assert.equal(r.total_lines, 15);
  assert.match(reasons(f, "hop.docx"), /số thứ tự tự động/);
  assert.doesNotMatch(reasons(f, "hop.docx"), /hình ảnh|bình luận|thay đổi/);
});

test("docx: only the accepted text of tracked changes, and it says what is missing", () => {
  const change = 'w:id="1" w:author="x"';
  const body = [
    `<w:p>${run("Giá ")}<w:del ${change}><w:r><w:delText>100</w:delText></w:r></w:del><w:ins ${change}>${run("120")}</w:ins>${run(" triệu")}</w:p>`,
    `<w:p><w:moveFrom ${change}>${run("chỗ cũ")}</w:moveFrom><w:moveTo ${change}>${run("chỗ mới")}</w:moveTo></w:p>`,
    `<w:p><w:pPr><w:rPr><w:del ${change}/></w:rPr></w:pPr>${run("Nửa trước, ")}</w:p>`,
    p("nửa sau."),
    `<w:tbl><w:tr><w:trPr><w:del ${change}/></w:trPr>${cell(`<w:p><w:del ${change}><w:r><w:delText>hàng đã xoá</w:delText></w:r></w:del></w:p>`)}</w:tr><w:tr>${cell(p("còn lại"))}</w:tr></w:tbl>`,
    `<w:p><w:pPr><w:pPrChange ${change}><w:pPr>${listItem(0)}</w:pPr></w:pPrChange></w:pPr>${run("không còn là danh sách")}</w:p>`,
    `<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>chữ ẩn</w:t></w:r><w:r><w:drawing/></w:r></w:p>`,
  ].join("");
  const f = fixture({ "gia.docx": docx(body, { "word/comments.xml": xml("<w:comments/>") }) });
  assert.deepEqual(lines(f, "gia.docx"), ["Giá 120 triệu", "chỗ mới", "Nửa trước, nửa sau.", "còn lại", "không còn là danh sách", "chữ ẩn"]);
  const said = reasons(f, "gia.docx");
  for (const part of [/theo dõi thay đổi/, /bình luận/, /hình ảnh/, /chữ đặt ẩn/]) assert.match(said, part);
  assert.doesNotMatch(said, /số thứ tự/);
});

test("documents go through the same walls: secrets, label, hard links, masking and paging", () => {
  const body = docx(p("mật khẩu: hunter2abc") + p("dòng hai") + p("dòng ba"));
  const f = fixture({ "a.docx": body, "my-secret.docx": body });
  refused(f, "my-secret.docx", "SECRET_FILE", /bí mật/);
  assert.throws(() => fileRead(as(f.ctx, { ...PHONE, maxLabel: "ca_nhan" }), { files: [{ workspace: "w", path: "a.docx" }] }), { code: "NOT_FOUND" });
  const r = read(f, "a.docx");
  assert.deepEqual([r.text.split("\n")[0], r.masked], ["mật khẩu: [đã che]", true]);
  const page = readAll(f, "a.docx", { from_line: 2, to_line: 2 }).files[0]!;
  assert.deepEqual([page.text, page.next_line, page.total_lines, page.hash], ["dòng hai\n", 3, 3, r.hash]);
  linkSync(join(f.root, "a.docx"), join(f.root, "hard.docx"));
  refused(f, "hard.docx", "OUTSIDE_WORKSPACE", /liên kết cứng/);
});

test("fileHash: the hash of file_read behind the same walls, for any bytes", () => {
  const files = { "a.txt": "xin chào", "a.docx": docx(p("a")), "a.pdf": pdf([line(700, "x")]) };
  // file_read refuses these three; a hash needs no decoding, so it takes them.
  const odd = { "anh.bin": Buffer.from([0, 1, 2, 255]), "hong.pdf": "không phải PDF", "hong.docx": "broken" };
  const f = fixture({ ...files, ...odd, "my-secret.txt": "x", "to.bin": "" });
  const hash = (path: string, ctx = f.ctx, workspace = "w") => fileHash(ctx, { workspace, path });
  for (const name of Object.keys(files)) assert.equal(hash(name), read(f, name).hash, name);
  for (const [name, content] of Object.entries(odd)) assert.equal(hash(name), sha256(Buffer.from(content)), name);

  assert.throws(() => hash("a.txt", as(f.ctx, { ...PHONE, maxLabel: "ca_nhan" })), { code: "NOT_FOUND" });
  assert.throws(() => hash("a.txt", f.ctx, "khac"), { code: "NOT_FOUND" });
  assert.throws(() => hash("khong-co.txt"), { code: "NOT_FOUND" });
  assert.throws(() => hash("my-secret.txt"), { code: "SECRET_FILE" });
  assert.throws(() => hash("../a.txt"), { code: "OUTSIDE_WORKSPACE" });
  linkSync(join(f.root, "a.txt"), join(f.root, "cung.txt"));
  assert.throws(() => hash("cung.txt"), { code: "OUTSIDE_WORKSPACE" });
  truncateSync(join(f.root, "to.bin"), 20 * 1024 * 1024 + 1);
  assert.throws(() => hash("to.bin"), { code: "TOO_LARGE" });
});

test("docx: a deleted paragraph mark at the end of a cell or note keeps its text there", () => {
  const gone = '<w:rPr><w:del w:id="1"/></w:rPr>';
  const table = `<w:tbl><w:tr>${cell(p("trong ô một", gone))}${cell(p("ô hai"))}</w:tr></w:tbl>`;
  const footnotes = xml(`<w:footnotes ${W}><w:footnote w:id="1">${p("chú thích một", gone)}</w:footnote><w:footnote w:id="2">${p("chú thích hai")}</w:footnote></w:footnotes>`);
  const f = fixture({ "a.docx": docx(p("trước bảng", gone + style("u1")) + table + p("sau bảng"), { "word/footnotes.xml": footnotes, "word/styles.xml": styles }) });
  assert.deepEqual(lines(f, "a.docx"), ["# trước bảng", "trong ô một | ô hai", "sau bảng", "[^1]: chú thích một", "[^2]: chú thích hai"]);
});

test("docx: merged cells keep their columns", () => {
  const wide = (n: string, text: string) => `<w:tc><w:tcPr><w:gridSpan w:val="${n}"/></w:tcPr>${p(text)}</w:tc>`;
  const rows = [
    `${cell(p("a"))}${cell(p("b"))}${cell(p("c"))}`,
    `${wide("2", "gộp")}${cell(p("c2"))}`,
    `<w:trPr><w:gridBefore w:val="2"/></w:trPr>${cell(p("c3"))}`,
    `${wide("999999999", "rất rộng")}${cell(p("z"))}`,
  ];
  const f = fixture({ "a.docx": docx(`<w:tbl>${rows.map((r) => `<w:tr>${r}</w:tr>`).join("")}</w:tbl>`) });
  const got = lines(f, "a.docx");
  assert.deepEqual(got.slice(0, 3), ["a | b | c", "gộp |  | c2", " |  | c3"]);
  assert.equal(got[3]!.split(" | ").length, 64, "a span is capped at the widest table Word allows");
});

test("docx: levels that make no sense are ignored, and the body is inflated once", () => {
  const odd = p("mức âm", '<w:numPr><w:ilvl w:val="-3"/><w:numId w:val="3"/></w:numPr>') + p("tiêu đề âm", '<w:outlineLvl w:val="-9"/>') + p("tiêu đề lạ", '<w:outlineLvl w:val="x"/>');
  assert.deepEqual(lines(fixture({ "a.docx": docx(odd) }), "a.docx"), ["- mức âm", "tiêu đề âm", "tiêu đề lạ"]);
  const big = p("chữ ".repeat(50_000));
  const work = readDocx(docx(big), "b.docx", () => {}).work;
  assert.ok(work < Buffer.byteLength(big) * 1.5, `${work} bytes inflated`);
});

// ---------- Excel ----------

test("xlsx: sheets, strings, numbers, dates, booleans, errors and saved formula values", () => {
  const shared = xml('<sst><si><t>Hạng mục</t></si><si><r><t>Chi </t></r><r><t>phí</t></r><rPh><t>đọc âm</t></rPh></si></sst>');
  const numberStyles = xml(`<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy\\ hh:mm"/><numFmt numFmtId="165" formatCode="[Red]#,##0 &quot;đ&quot;"/>
    <numFmt numFmtId="166" formatCode="[h]:mm"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs>
    <cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="20"/><xf numFmtId="166"/></cellXfs></styleSheet>`);
  const rows = [
    row(1, '<c r="A1" t="s"><v>0</v></c>', '<c r="B1" t="s"><v>1</v></c>', text("C1", "Ghi\nchú")),
    row(2, num("B2", 45658, 1), num("C2", 45658.5, 2), num("D2", 1500000, 3), num("E2", 0.375, 4), num("F2", 1.5, 5)),
    row(3, '<c r="A3" s="1"/>'),
    row(4, '<c r="A4" t="b"><v>1</v></c>', '<c r="B4" t="e"><v>#DIV/0!</v></c>', '<c r="C4"><f>A1*2</f><v>0.30000000000000004</v></c>',
      '<c r="D4" t="str"><f>"x"</f><v>kết quả</v></c>', '<c r="E4"><f>SUM(A1)</f></c>'),
    row(5, num("A5", 1), num("D5", 2), num("AZ5", 3)),
    row(6, num("A6", 60, 1), num("B6", 1, 1), num("C6", -1, 1)),
  ].join("");
  const bytes = xlsx(
    [{ name: "Tổng hợp", rows }, { name: "Nháp", rows: row(1, num("A1", 7)), state: "hidden" }, { name: "Trống", rows: "" }],
    { "xl/sharedStrings.xml": shared, "xl/styles.xml": numberStyles, "xl/charts/chart1.xml": "<c/>" },
  );
  const f = fixture({ "so.xlsx": bytes });
  assert.equal(read(f, "so.xlsx").kind, "xlsx");
  assert.deepEqual(lines(f, "so.xlsx"), [
    "## Tổng hợp",
    "A1: Hạng mục | Chi phí | Ghi chú",
    "B2: 2025-01-01 | 2025-01-01 12:00 | 1500000 | 09:00 | 36:00",
    "A4: TRUE | #DIV/0! | 0.30000000000000004 | kết quả",
    "A5: 1 |  |  | 2 | AZ5: 3",
    "A6: 1900-02-29 | 1900-01-01 | -1",
    "## Nháp (ẩn)",
    "A1: 7",
    "## Trống",
  ]);
  const said = reasons(f, "so.xlsx");
  for (const part of [/giá trị đã lưu/, /1 ô công thức chưa có giá trị/, /biểu đồ/, /không áp định dạng/]) assert.match(said, part);
});

test("xlsx: the 1904 date system, and cells without an address", () => {
  const numberStyles = xml('<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>');
  const f = fixture({ "mac.xlsx": xlsx([{ name: "S", rows: `${row(1, num("A1", 44196, 1))}<row><c><v>5</v></c><c><v>6</v></c></row>` }], { "xl/styles.xml": numberStyles }, true) });
  assert.deepEqual(lines(f, "mac.xlsx"), ["## S", "A1: 2025-01-01", "A2: 5 | 6"]);
});

test("xlsx: a huge sheet is cut and says so; a document that takes too long is refused", () => {
  const rows = Array.from({ length: 31_000 }, (_, r) => row(r + 1, ...Array.from({ length: 10 }, (_, c) => num(`${String.fromCharCode(65 + c)}${r + 1}`, r * 10 + c)))).join("");
  const f = fixture({ "to.xlsx": xlsx([{ name: "S", rows }]) });
  quickly(6000, () => {
    const r = readAll(f, "to.xlsx", { to_line: 2 });
    assert.equal(r.files[0]!.total_lines, 30_001);
    assert.equal(r.omitted_count, 1);
    assert.match(r.omitted_reason.join(), /dừng sau 300000 ô/);
  });
  let t = 0;
  f.ctx.now = () => (t += 1000);
  refused(f, "to.xlsx", "TOO_LARGE", /quá 5 giây/);
});

// ---------- hostile, broken and old files ----------

test("xlsx: cell addresses, rows and string numbers outside the sheet are refused, never looped over", () => {
  const one = (rows: string, extra: Record<string, string> = {}) => xlsx([{ name: "S", rows }], extra);
  const at = (ref: string) => one(row(1, num(ref, 1)));
  const bad: Record<string, Buffer> = {
    "dai.xlsx": at("A".repeat(300) + "1"), "cot.xlsx": at("XFE1"), "bon-chu.xlsx": at("AAAA1"), "hang-0.xlsx": at("A0"),
    "hang-to.xlsx": at("A1048577"), "khong-hang.xlsx": at("AB"), "rac.xlsx": at("1A"),
    "row-0.xlsx": one(`<row r="0">${num("A1", 1)}</row>`), "row-vo-cuc.xlsx": one(`<row r="1e400">${num("A1", 1)}</row>`),
    "qua-cot.xlsx": one(`<row>${"<c><v>1</v></c>".repeat(16_385)}</row>`),
    "chuoi.xlsx": one(row(1, '<c r="A1" t="s"><v>7</v></c>'), { "xl/sharedStrings.xml": xml("<sst><si><t>một</t></si></sst>") }),
  };
  const f = fixture({ ...bad, "mep.xlsx": one(row(1_048_576, num("XFD1048576", 5))), "thuong.xlsx": one(row(2, num("b2", 7))) });
  for (const name of Object.keys(bad)) refused(f, name, "INVALID", /hỏng/);
  assert.deepEqual(lines(f, "mep.xlsx"), ["## S", "XFD1048576: 5"]);
  assert.deepEqual(lines(f, "thuong.xlsx"), ["## S", "B2: 7"]);
  const r = workspaceInspect(f.ctx, { workspace: "w", query: "không có chữ này" });
  assert.deepEqual(r.matches, []);
});

test("zip bombs and oversized packages are refused quickly", () => {
  const zeros = Buffer.alloc(100 * 1024 * 1024);
  const many = Object.fromEntries(Array.from({ length: 5001 }, (_, i) => [`x${i}`, ""]));
  const zip64 = Buffer.from(docx(p("a")));
  zip64.writeUInt32LE(0xffffffff, zip64.length - 6);
  const thirty = `<w:document ${W}><!--${"ab".repeat(15 * 1024 * 1024)}--></w:document>`;
  const f = fixture({
    "bomb.docx": zip({ "word/document.xml": zeros }),
    "lies.docx": zip({ "word/document.xml": zeros }, { declared: 10 }),
    "ratio.docx": zip({ "word/document.xml": Buffer.alloc(20 * 1024 * 1024, "a") }),
    // Each part is below the cap; together they are not.
    "total.docx": zip({ "word/header1.xml": thirty, "word/header2.xml": thirty, "word/document.xml": thirty }, { store: false }),
    "many.docx": zip(many),
    "zip64.docx": zip64,
  });
  quickly(5000, () => {
    for (const name of ["bomb.docx", "lies.docx", "ratio.docx", "many.docx", "zip64.docx"]) refused(f, name, "TOO_LARGE", /quá|zip64/);
    refused(f, "total.docx", "TOO_LARGE", /giải nén quá lớn/);
  });
});

test("broken, encrypted, fake and old files give a plain error", () => {
  const good = docx(p("a"));
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504)]);
  const locked = Buffer.concat([ole, Buffer.from("EncryptedPackage", "utf16le")]);
  const method = Buffer.from(good);
  method.writeUInt16LE(99, method.indexOf(Buffer.from([0x50, 0x4b, 1, 2])) + 10);
  const f = fixture({
    "cut.docx": good.subarray(0, good.length - 30), "noise.docx": Buffer.from("PK\u0003\u0004 not a zip at all, just words"),
    "text.docx": "just text", "locked.xlsx": locked, "old-inside.docx": ole, "~$hop.docx": Buffer.alloc(162),
    "flag.docx": zip({ "word/document.xml": "<a/>" }, { flags: 1 }), "method.docx": method,
    "dtd.docx": docx("", { "word/styles.xml": '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>' }),
    "tag.docx": docx("<w:p><w:r"), "book.xlsx": good, "word.docx": xlsx([{ name: "S", rows: "" }]),
    "a.doc": ole, "a.xls": ole, "a.ppt": ole, "a.pptx": good, "a.rtf": "{\\rtf1 hello}", "rtf.doc": "{\\rtf1 hello}",
    "a.pdf": "not a pdf",
  });
  for (const name of ["cut.docx", "noise.docx", "method.docx", "tag.docx"]) refused(f, name, "INVALID", /hỏng/);
  refused(f, "text.docx", "INVALID", /không phải file Word/);
  refused(f, "locked.xlsx", "INVALID", /mật khẩu/);
  refused(f, "flag.docx", "INVALID", /mật khẩu/);
  refused(f, "old-inside.docx", "INVALID", /định dạng Word cũ/);
  refused(f, "~$hop.docx", "INVALID", /file tạm/);
  refused(f, "dtd.docx", "INVALID", /DTD/);
  refused(f, "book.xlsx", "INVALID", /không phải file Excel/);
  refused(f, "word.docx", "INVALID", /không phải file Word/);
  for (const name of ["a.doc", "rtf.doc"]) refused(f, name, "INVALID", /\.doc\).*\.docx/);
  refused(f, "a.xls", "INVALID", /hỏng/);
  for (const name of ["a.ppt", "a.pptx"]) refused(f, name, "INVALID", /PowerPoint.*pdf/);
  refused(f, "a.rtf", "INVALID", /RTF.*\.docx/);
  refused(f, "a.pdf", "INVALID", /không phải PDF/);
});

test("the extension alone decides nothing", () => {
  const f = fixture({ "goi.zip": docx(p("a")), "xuat.xls": "<table><tr><td>Đơn hàng</td></tr></table>", "ghi.doc": "chỉ là chữ" });
  assert.equal(read(f, "goi.zip").text, "a\n");
  assert.match(read(f, "xuat.xls").text, /Đơn hàng/);
  assert.equal(read(f, "ghi.doc").kind, undefined);
});

test("hostile XML is parsed in linear time", () => {
  const name = "a".repeat(2_000_000);
  const f = fixture({
    "attr.docx": docx(`<w:p ${name}><w:r><w:t>ok</w:t></w:r></w:p>`),
    "space.docx": docx(`<w:pStyle${" ".repeat(2_000_000)}x/>`),
    "open.docx": docx("<!--".repeat(500_000)),
    "quote.docx": docx(`<w:p a="${">".repeat(1_000_000)}`),
    "amp.docx": docx(p("&".repeat(2_000_000))),
    "deep.docx": docx(`${"<w:tbl><w:tr><w:tc>".repeat(100_000)}${p("sâu")}`),
  });
  quickly(5000, () => {
    assert.equal(read(f, "attr.docx").text, "ok\n");
    read(f, "space.docx");
    refused(f, "open.docx", "INVALID", /hỏng/);
    refused(f, "quote.docx", "INVALID", /hỏng/);
    assert.equal(read(f, "amp.docx").total_lines, 1);
    read(f, "deep.docx");
  });
});

// ---------- PDF ----------

test("pdf: page markers, Vietnamese from the text layer, the hash of the file", () => {
  const bytes = pdf([`${line(700, "Trang m\\002t: \\001\\002i h\\002i")} ${line(680, "password = hunter2abc")}`, line(700, "Trang hai")]);
  const f = fixture({ "a.pdf": bytes });
  const r = read(f, "a.pdf");
  assert.equal(r.kind, "pdf");
  assert.equal(r.hash, sha256(bytes));
  assert.deepEqual(lines(f, "a.pdf"), ["--- trang 1 ---", "Trang mạt: Đại hại", "password = [đã che]", "--- trang 2 ---", "Trang hai"]);
  assert.match(reasons(f, "a.pdf"), /chỉ lấy lớp chữ/);
  assert.equal(readAll(f, "a.pdf").omitted_count, 0);
});

test("pdf: a scan, a partly scanned file, a password and a damaged file say what they are", () => {
  const drawing = "0 0 100 100 re f";
  const f = fixture({
    "scan.pdf": pdf([drawing, drawing]), "mixed.pdf": pdf([line(700, "co chu"), drawing]),
    "locked.pdf": pdf([line(700, "kin")], { encrypt: true }), "broken.pdf": "%PDF-1.7\nnothing that helps",
  });
  const scan = readAll(f, "scan.pdf");
  assert.deepEqual([scan.files[0]!.text, scan.files[0]!.total_lines, scan.files[0]!.kind, scan.omitted_count], ["", 0, "pdf", 2]);
  assert.match(scan.omitted_reason.join(), /scan.*chưa đọc được/);
  const mixed = readAll(f, "mixed.pdf");
  assert.deepEqual(mixed.files[0]!.text.split("\n"), ["--- trang 1 ---", "co chu", "--- trang 2 ---", ""]);
  assert.match(mixed.omitted_reason.join(), /trang 2 không có lớp chữ/);
  assert.equal(mixed.omitted_count, 1);
  refused(f, "locked.pdf", "INVALID", /mật khẩu/);
  refused(f, "broken.pdf", "INVALID", /PDF hỏng/);
});

test("pdf: the parser is stopped when it runs out of time, and one call has a total budget", () => {
  assert.throws(() => readPdf(pdf([line(700, "x")]), "x.pdf", 20), { code: "TOO_LARGE", message: /quá/ });
  const f = fixture({ "a.pdf": pdf([line(700, "x")]) });
  let t = 0;
  f.ctx.now = () => (t += 40_000);
  refused(f, "a.pdf", "TOO_LARGE", /Đọc "a\.pdf" riêng/);
});

// ---------- search ----------

test("pdf: text cut by a limit says which limit and which page, also on the last page", () => {
  // 2,100 lines of 1,000 characters are just over the 2,000,000 character limit. The tiny font
  // keeps them on the page: pdfjs leaves out what is drawn outside it.
  const lots = (n: number) => Array.from({ length: n }, (_, i) => `BT /F1 1 Tf 72 ${700 - (i % 50) * 12} Td (${"x".repeat(1000)}) Tj ET`).join(" ");
  const last = readPdf(pdf([lots(2100)]), "a.pdf");
  assert.ok(last.cut > 0, "cut on the last page must be counted");
  assert.match(last.notes.join(" | "), /trang 1 bị cắt dở/);
  assert.doesNotMatch(last.notes.join(" | "), /trang đầu/);

  const middle = readPdf(pdf([lots(1500), lots(1500), line(700, "cuối")]), "b.pdf");
  assert.equal(middle.cut, 2);
  assert.match(middle.notes.join(" | "), /trang 2 bị cắt dở/);
  assert.match(middle.notes.join(" | "), /2\/3 trang đầu/);
});

test("pdf: stopping for time says so and keeps the pages already read", () => {
  const got = readPdf(pdf([line(700, "một"), line(700, "hai"), line(700, "ba")]), "a.pdf", 15_000, 0);
  assert.equal(got.cut, 2);
  assert.match(got.notes.join(" | "), /hết thời gian.*1\/3 trang/);
  assert.doesNotMatch(got.notes.join(" | "), /quá dài/);
});

test("search looks inside docx and xlsx, and counts what it could not look into", () => {
  const f = fixture({
    "a.docx": docx(p("Quyết định: hoãn phát hành") + p("password = hunter2abc")),
    "b.xlsx": xlsx([{ name: "S", rows: row(3, text("B3", "hoãn phát hành sang tuần sau")) }]),
    "c.pdf": pdf([line(700, "hoan phat hanh")]),
    "d.docx": "broken",
    "~$a.docx": "ten",
    "e.doc": Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]),
  });
  mkdirSync(join(f.root, "trong"));
  const r = workspaceInspect(f.ctx, { workspace: "w", query: "hoãn PHÁT hành" });
  assert.deepEqual(r.matches!.map((m) => [m.path, m.line, m.text]), [
    ["a.docx", 1, "Quyết định: hoãn phát hành"],
    ["b.xlsx", 2, "B3: hoãn phát hành sang tuần sau"],
  ]);
  const said = r.omitted_reason.join(" | ");
  assert.match(said, /PDF: chưa tìm trong nội dung, đọc theo tên bằng file_read: 1/);
  assert.match(said, /tài liệu không đọc được.*: 2/);
  assert.match(said, /file tạm của Word\/Excel.*: 1/);
  assert.equal(r.omitted_count, 4);
  assert.equal(r.next, undefined);
  assert.deepEqual(workspaceInspect(f.ctx, { workspace: "w", query: "hunter2" }).matches, []);
});

test("search stops inside a large document when the scan time is up", () => {
  const rows = Array.from({ length: 20_000 }, (_, r) => row(r + 1, num(`A${r + 1}`, r), num(`B${r + 1}`, r))).join("");
  const f = fixture({ "to.xlsx": xlsx([{ name: "S", rows }]) });
  let t = 0;
  f.ctx.now = () => (t += 300);
  const r = workspaceInspect(f.ctx, { workspace: "w", query: "1" });
  assert.deepEqual(r.matches, []);
  assert.match(r.omitted_reason.join(), /quá 2 giây/);
  assert.ok(r.omitted_count > 0 && r.next);
});
