import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Content, documentCreate, inline, markdownBlocks, type Sheet, writeZip } from "../src/adapters/docgen.ts";
import { fileRead } from "../src/adapters/files.ts";
import { openZip, parseXml } from "../src/adapters/office.ts";
import { fileUndo } from "../src/adapters/write.ts";
import { sha256 } from "../src/core/db.ts";
import type { Ctx, Label } from "../src/core/types.ts";
import { makeCtx } from "./helpers.ts";

const temps: string[] = [];
const open: Ctx[] = [];
after(() => {
  for (const ctx of open) ctx.db.close();
  for (const t of temps) rmSync(t, { recursive: true, force: true, maxRetries: 3 });
});

function fixture(labels: Record<string, Label> = { w: "noi_bo" }) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "aio-docgen-")));
  temps.push(base);
  mkdirSync(join(base, "data"));
  const roots = Object.fromEntries(Object.keys(labels).map((name) => [name, join(base, name)]));
  for (const root of Object.values(roots)) mkdirSync(root);
  const workspaces = Object.entries(labels).map(([name, label]) => ({ name, path: roots[name]!, rights: ["doc", "sua"] as ("doc" | "sua")[], label }));
  const ctx = makeCtx({ path: join(base, "data", "aio.db"), workspaces });
  open.push(ctx);
  return { base, root: roots["w"]!, roots, ctx };
}
type F = ReturnType<typeof fixture>;
const create = (f: F, path: string, content: Content, workspace = "w") => documentCreate(f.ctx, { workspace, path, content });
const word = (f: F, path: string, markdown: string) => create(f, path, { kind: "word", markdown });
const lines = (f: F, path: string) => fileRead(f.ctx, { files: [{ workspace: "w", path }] }).files[0]!.text.split("\n").slice(0, -1);

function parts(f: F, path: string) {
  const zip = openZip(readFileSync(join(f.root, path)), path, () => {});
  return { names: zip.names, xml: (name: string) => zip.xml(name)! };
}

/** Every XML part must be well formed: tags nest, one root, no raw "<" or "&". Word refuses the file otherwise. */
function wellFormed(f: F, path: string): void {
  const p = parts(f, path);
  for (const name of p.names.filter((n) => /\.(xml|rels)$/.test(n))) {
    const text = p.xml(name);
    const stack: string[] = [];
    let roots = 0;
    parseXml(text, name, () => {}, {
      open(tag, _, from) {
        if (!stack.length) roots++;
        stack.push(tag);
        assert.ok(text[from] === "<", name);
      },
      close(tag) {
        assert.equal(stack.pop(), tag, `${path}!${name}: tags cross`);
      },
      text(raw) {
        assert.doesNotMatch(raw, /&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/, name);
      },
    });
    assert.deepEqual([stack, roots], [[], 1], `${path}!${name}`);
    assert.doesNotMatch(text, /[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFE\uFFFF]/, name);
  }
}

function refused(work: () => unknown, code: string, message: RegExp): void {
  assert.throws(work, (e: Error & { code: string }) => {
    assert.equal(e.code, code, e.message);
    assert.match(e.message, message);
    return true;
  });
}

const REPORT = `# BÁO CÁO THÁNG

Kính gửi: **Ban giám đốc**, xin *trân trọng* báo cáo.  
Dòng hai cùng đoạn.

## Kết quả

1. Doanh thu
2. Chi phí
   - điện
   - nước
     1. tầng một

Đoạn chen giữa.

1. Đánh số lại
2. Tiếp

| Hạng mục | Số tiền | Ghi chú |
|:---|---:|:---:|
| Điện | 1.200.000 | a \\| b |
| Nước |  |

> Trích lời người phụ trách.

Xem [tài liệu](https://example.com/a) và ![ảnh](x.png).

\\pagebreak

### Phụ lục

\`\`\`
const x = 1 < 2 && "y";
\`\`\`

---
`;

// ---------- Word ----------

test("a column gets width by what is in it, and the columns fill the page exactly once", () => {
  const f = fixture();
  const widths = (name: string, markdown: string) => {
    word(f, name, markdown);
    return [...parts(f, name).xml("word/document.xml").matchAll(/<w:gridCol w:w="(\d+)"/g)].map((m) => Number(m[1]));
  };
  const long = "Đã gộp, bật, lợi ích cho tiến trình chạy lâu thì chưa đo thật nên cần xem lại";
  const [a, b, c] = widths("a.docx", `| Mã | Tên công tắc | Tình trạng |\n|---|---|---|\n${`| A-1 | \`tenCongTacRatLaDai\` | ${long} |\n`.repeat(5)}`) as [number, number, number];
  assert.ok(a < b && b < c, `${a} ${b} ${c}`);
  assert.ok(a + b + c <= 9071 && a + b + c > 8900);
  const many = widths("b.docx", `|${" cột |".repeat(30)}\n|${"---|".repeat(30)}\n|${" dữ-liệu-dài |".repeat(30)}\n`);
  assert.ok(many.length === 30 && many.every((w) => w > 0) && many.reduce((x, y) => x + y) <= 9071);
  const from = performance.now();
  widths("c.docx", `| a | b |\n|---|---|\n${`| ${"chữ ".repeat(40)}| ${"x".repeat(300)} |\n`.repeat(400)}`);
  assert.ok(performance.now() - from < 4000);
});

test("word: headings, lists, tables, quote, page break and links come out as written, and read back", () => {
  const f = fixture();
  const r = word(f, "bc/Báo cáo.docx", REPORT);
  assert.deepEqual(r.files.map((x) => [x.path, x.action]), [["bc/Báo cáo.docx", "tao"]]);
  assert.equal(r.files[0]!.hash, sha256(readFileSync(join(f.root, "bc/Báo cáo.docx"))));
  assert.match(r.readback, /3 tiêu đề, 1 bảng, 3 dòng bảng.*Chưa mở bằng Word/);
  wellFormed(f, "bc/Báo cáo.docx");
  assert.deepEqual(lines(f, "bc/Báo cáo.docx"), [
    "# BÁO CÁO THÁNG", "Kính gửi: Ban giám đốc, xin trân trọng báo cáo.", "Dòng hai cùng đoạn.", "## Kết quả",
    "- Doanh thu", "- Chi phí", "  - điện", "  - nước", "    - tầng một", "Đoạn chen giữa.", "- Đánh số lại", "- Tiếp",
    "Hạng mục | Số tiền | Ghi chú", "Điện | 1.200.000 | a | b", "Nước |  | ", "Trích lời người phụ trách.",
    "Xem tài liệu (https://example.com/a) và ảnh (x.png).", "### Phụ lục", 'const x = 1 < 2 && "y";',
  ]);
  const p = parts(f, "bc/Báo cáo.docx");
  const body = p.xml("word/document.xml");
  assert.match(body, /<w:pgSz w:w="11906" w:h="16838"\/>/);
  assert.match(body, /w:top="1134" w:right="1134" w:bottom="1134" w:left="1701"/);
  assert.match(body, /<w:tblHeader\/>/);
  assert.match(body, /<w:br w:type="page"\/>/);
  assert.match(body, /<w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">Ban giám đốc/);
  assert.match(body, /<w:i\/><w:iCs\/><\/w:rPr><w:t xml:space="preserve">trân trọng/);
  assert.match(body, /<w:br\/>/);
  assert.doesNotMatch(body, /hyperlink/);
  const styles = p.xml("word/styles.xml");
  assert.match(styles, /w:ascii="Times New Roman"/);
  assert.match(styles, /<w:sz w:val="26"\/>/);
  assert.match(styles, /w:line="276"/);
  for (let n = 1; n <= 6; n++) assert.match(styles, new RegExp(`<w:name w:val="heading ${n}"/>`));
  // Two numbered lists, two numberings, so the second starts at 1 again.
  const numIds = [...body.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map((m) => Number(m[1]));
  assert.deepEqual(numIds, [2, 2, 1, 1, 2, 3, 3]);
  assert.match(p.xml("word/numbering.xml"), /<w:num w:numId="3">.*<w:startOverride w:val="1"\/>/);
});

test("markdown: marks that pair with nothing stay, snake_case is not italic, hostile strings are quick", () => {
  const show = (s: string) => inline(s).map((x) => (x.br ? "\n" : `${x.bold ? "B:" : ""}${x.italic ? "I:" : ""}${x.text}`)).filter(Boolean);
  assert.deepEqual(show("a ** b"), ["a ** b"]);
  assert.deepEqual(show("2*3 = 6"), ["2", "*", "3 = 6"]);
  assert.deepEqual(show("ten_bien_nay"), ["ten_bien_nay"]);
  assert.deepEqual(show("***cả hai***"), ["B:I:cả hai"]);
  assert.deepEqual(show("\\*không\\*"), ["*không*"]);
  assert.deepEqual(markdownBlocks("5) năm\n6) sáu").map((b) => (b.kind === "item" ? [b.ordered, b.start] : b.kind)), [[true, 5], [true, 6]]);
  const started = performance.now();
  for (const hostile of ["[".repeat(200_000), "](".repeat(100_000), "*a ".repeat(100_000), "_".repeat(200_000), "`".repeat(100_001), `#${" ".repeat(200_000)}x`,
    `1. ${" ".repeat(200_000)}\u2028x`, `${"|".repeat(50)}\n${"-|".repeat(50)}`, `- ${" ".repeat(100_000)}`, `${" ".repeat(100_000)}|\n${" ".repeat(100_000)}-`, "> ".repeat(100_000), "a  \n".repeat(100_000), "a\\\n".repeat(100_000)])
    markdownBlocks(hostile);
  assert.ok(performance.now() - started < 3000, "linear");
});

test("word: nothing is overwritten, names must fit, and masked or empty text is refused", () => {
  const f = fixture();
  word(f, "a.docx", "một");
  refused(() => word(f, "a.docx", "hai"), "INVALID", /đã có, không ghi đè.*"a \(2\)\.docx"/);
  assert.deepEqual(lines(f, "a.docx"), ["một"]);
  refused(() => word(f, "a.doc", "x"), "INVALID", /\.docx/);
  refused(() => word(f, "CLAUDE.md", "x"), "FORBIDDEN", /CLAUDE\.md/);
  refused(() => word(f, "b.docx", "mật khẩu: [đã che]"), "INVALID", /đã che/);
  refused(() => word(f, "b.docx", "  \n "), "INVALID", /trống/);
  refused(() => word(f, "b.docx", `|${"a|".repeat(64)}\n|${"-|".repeat(64)}`), "INVALID", /63/);
  refused(() => word(f, "b.docx", "a".repeat(1_000_001)), "TOO_LARGE", /dài hơn/);
  assert.deepEqual(readdirSync(f.root), ["a.docx"]);
  word(f, "la.docx", "ký tự lạ \u0001\u000b\uFFFE <w:t> & \"ngoặc\" \uD800 hết");
  wellFormed(f, "la.docx");
  assert.deepEqual(lines(f, "la.docx"), ['ký tự lạ  <w:t> & "ngoặc"  hết']);
});

test("document_create is one change: op_id replays nothing, and it can be undone", () => {
  const f = fixture();
  const input = { op_id: "d1", workspace: "w", path: "a.docx", content: { kind: "word" as const, markdown: "x" } };
  const first = documentCreate(f.ctx, input);
  assert.deepEqual(documentCreate(f.ctx, input), first);
  fileUndo(f.ctx, { change_id: first.change_id });
  assert.deepEqual(readdirSync(f.root), []);
});

// ---------- templates ----------

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const run = (t: string) => `<w:r><w:t xml:space="preserve">${t}</w:t></w:r>`;
const para = (...runsInside: string[]) => `<w:p>${runsInside.join("")}</w:p>`;
const rel = (id: string, type: string, target: string, external = false) => `<Relationship Id="${id}" Type="${REL}${type}" Target="${target}"${external ? ' TargetMode="External"' : ""}/>`;
const rels = (...list: string[]) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.join("")}</Relationships>`;

/** A template as a Vietnamese Word might save it: heading styles under other ids, its own list, header and footer. */
function template(body: string, more: Record<string, string> = {}): Buffer {
  const type = (name: string, kind: string) => `<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml"/>`;
  const all: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${
      type("word/document.xml", "document.main")}${type("word/styles.xml", "styles")}${type("word/header1.xml", "header")}${type("word/footer1.xml", "footer")}${type("word/settings.xml", "settings")}${type("word/numbering.xml", "numbering")}</Types>`,
    "_rels/.rels": rels(rel("rId1", "officeDocument", "word/document.xml")),
    "word/_rels/document.xml.rels": rels(rel("rId1", "styles", "styles.xml"), rel("rId2", "header", "header1.xml"), rel("rId3", "footer", "footer1.xml"), rel("rId4", "settings", "settings.xml"), rel("rId5", "numbering", "numbering.xml")),
    "word/document.xml": `<w:document ${W}><w:body>${body}<w:sectPr><w:headerReference w:type="default" r:id="rId2"/><w:footerReference w:type="default" r:id="rId3"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="567" w:right="567" w:bottom="567" w:left="567"/><w:sectPrChange w:id="9"><w:sectPr/></w:sectPrChange></w:sectPr></w:body></w:document>`,
    "word/styles.xml": `<w:styles ${W}><w:style w:type="paragraph" w:styleId="u1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Chữ riêng của mẫu"/></w:style></w:styles>`,
    "word/numbering.xml": `<w:numbering ${W}><w:abstractNum w:abstractNumId="4"/><w:num w:numId="7"><w:abstractNumId w:val="4"/></w:num></w:numbering>`,
    "word/header1.xml": `<w:hdr ${W}>${para(run("CÔNG TY {{don"), run("_vi}}"))}</w:hdr>`,
    "word/footer1.xml": `<w:ftr ${W}>${para(run("Trang của {{don_vi}}"))}</w:ftr>`,
    "word/settings.xml": `<w:settings ${W}><w:attachedTemplate r:id="rId1"/></w:settings>`,
    "word/_rels/settings.xml.rels": rels(rel("rId1", "attachedTemplate", "file:///C:/x/Normal.dotm", true)),
    ...more,
  };
  return writeZip(new Map(Object.entries(all).map(([name, text]) => [name, Buffer.from(text, "utf8")])), Date.UTC(2026, 0, 1));
}

test("word with a template: its styles, page, header, footer and lists stay; the body is replaced", () => {
  const f = fixture();
  writeFileSync(join(f.root, "mau.docx"), template(para(run("NỘI DUNG CŨ"))));
  const r = create(f, "moi.docx", { kind: "word", markdown: "# Đầu đề\n\n> trích\n\n1. một\n\n| a |\n|---|\n| b |", template: { workspace: "w", path: "mau.docx" } });
  assert.match(r.readback, /1 tiêu đề, 1 bảng, 2 dòng bảng/);
  wellFormed(f, "moi.docx");
  const p = parts(f, "moi.docx");
  const body = p.xml("word/document.xml");
  assert.doesNotMatch(body, /NỘI DUNG CŨ/);
  assert.match(body, /<w:pStyle w:val="u1"\/>/, "the template's own heading style");
  assert.match(body, /<w:pStyle w:val="AioQuote"\/>/, "an id the template uses for something else is not taken over");
  assert.match(body, /w:left="567".*<w:sectPrChange/, "the template's page setup, whole");
  assert.match(body, /<w:numId w:val="10"\/>/);
  const numbering = p.xml("word/numbering.xml");
  assert.ok(numbering.indexOf('w:abstractNumId="9"') < numbering.indexOf("<w:num "), "abstract lists come before numbers");
  assert.match(p.xml("word/styles.xml"), /w:styleId="TableGrid"/);
  assert.doesNotMatch(p.xml("word/settings.xml") + p.xml("word/_rels/settings.xml.rels"), /attachedTemplate|Normal\.dotm/);
  assert.match(p.xml("word/header1.xml"), /CÔNG TY/);
  assert.equal(sha256(readFileSync(join(f.root, "mau.docx"))), sha256(template(para(run("NỘI DUNG CŨ")))), "the template is only read");
});

test("word with a template: notes of the old body go, separators stay, and a long mail-merge block goes whole", () => {
  const f = fixture();
  const notes = `<w:footnotes ${W}><w:footnote w:type="separator" w:id="0">${para(run("---"))}</w:footnote><w:footnote w:id="2">${para(run("chú thích cũ"))}</w:footnote><w:footnote w:id="3"/></w:footnotes>`;
  const settings = `<w:settings ${W}><w:mailMerge><w:query w:val="x"/></w:mailMerge><w:attachedTemplate r:id="rId1"></w:attachedTemplate><w:zoom w:percent="90"/></w:settings>`;
  writeFileSync(join(f.root, "mau.docx"), template(para(run("cũ")), { "word/footnotes.xml": notes, "word/settings.xml": settings }));
  create(f, "moi.docx", { kind: "word", markdown: "mới", template: { workspace: "w", path: "mau.docx" } });
  wellFormed(f, "moi.docx");
  const p = parts(f, "moi.docx");
  assert.match(p.xml("word/footnotes.xml"), /separator/);
  assert.doesNotMatch(p.xml("word/footnotes.xml"), /chú thích cũ|w:id="3"/);
  assert.match(p.xml("word/settings.xml"), /<w:zoom/);
  assert.doesNotMatch(p.xml("word/settings.xml"), /mailMerge|attachedTemplate/);
});

test("word_mau: fields are filled in body, table, header and footer, even when split over runs", () => {
  const f = fixture();
  const body = para(run("Kính gửi {{"), run("nguoi_"), run("nhan}}, ngày {{ ngày }}."))
    + `<w:tbl><w:tr><w:tc>${para(run("{{so_tien}}"))}</w:tc><w:tc>${para(run("{{nguoi_nhan}} {{ghi_chu}}"))}</w:tc></w:tr></w:tbl>`;
  writeFileSync(join(f.root, "mau.docx"), template(body));
  const values = { nguoi_nhan: "Ông A & <B>", "ngày": "23/12/2026", so_tien: "1.000.000", ghi_chu: "dòng 1\ndòng 2 {{don_vi}}", don_vi: "MẪU" };
  const content: Content = { kind: "word_mau", template: { workspace: "w", path: "mau.docx" }, values };
  const r = create(f, "thu.docx", content);
  assert.match(r.readback, /đã thay 7 chỗ cho 5 trường/);
  wellFormed(f, "thu.docx");
  assert.deepEqual(lines(f, "thu.docx"), [
    "[Đầu trang] CÔNG TY MẪU", "Kính gửi Ông A & <B>, ngày 23/12/2026.", "1.000.000 | Ông A & <B> dòng 1 dòng 2 {{don_vi}}", "[Chân trang] Trang của MẪU",
  ]);
  const { don_vi: _, ...rest } = values;
  refused(() => create(f, "b.docx", { ...content, values: { ...rest, thua: "1", thua_nua: "2" } }), "INVALID", /Thiếu giá trị: don_vi\. Mẫu không có: thua, thua_nua\. Mẫu có các trường: .*nguoi_nhan/);
  refused(() => create(f, "b.docx", { ...content, values: { ...values, don_vi: "[đã che]" } }), "INVALID", /đã che/);
  refused(() => create(f, "b.docx", { ...content, values: { ...values, don_vi: 5 as unknown as string } }), "INVALID", /phải là chữ/);
  assert.deepEqual(readdirSync(f.root).sort(), ["mau.docx", "thu.docx"]);
});

test("templates that reach outside, or sit under a higher label, are refused", () => {
  const f = fixture({ w: "noi_bo", kh: "khach_hang" });
  writeFileSync(join(f.root, "anh-ngoai.docx"), template("", { "word/_rels/header1.xml.rels": rels(rel("rId1", "image", "http://example.com/x.png", true)) }));
  writeFileSync(join(f.root, "macro.docx"), template("", { "word/vbaProject.bin": "x" }));
  writeFileSync(join(f.root, "chu.docx"), "không phải zip");
  writeFileSync(join(f.roots["kh"]!, "mau.docx"), template(para(run("bí mật của khách"))));
  const from = (path: string, workspace = "w") => () => create(f, "ra.docx", { kind: "word", markdown: "x", template: { workspace, path } });
  // Other ways of writing the same link, and an encoding that would hide it from a text search.
  const long = `<p:Relationships xmlns:p="http://schemas.openxmlformats.org/package/2006/relationships"><p:Relationship Id='rId1' Type='${REL}image' Target='http://example.com/x.png' TargetMode='Extern&#97;l'></p:Relationship></p:Relationships>`;
  writeFileSync(join(f.root, "anh-khac.docx"), template("", { "word/_rels/header1.xml.rels": long }));
  const wide = template("", { "word/_rels/header1.xml.rels": "\uFEFF" + rels(rel("rId1", "image", "http://example.com/x.png", true)) });
  const zipped = openZip(wide, "w", () => {});
  const utf16 = writeZip(new Map(zipped.names.map((n) => [n, n.endsWith("header1.xml.rels") ? Buffer.from(zipped.xml(n)!.replace(/^\uFEFF?/, "\uFEFF"), "utf16le") : zipped.read(n)!])), Date.UTC(2026, 0, 1));
  writeFileSync(join(f.root, "utf16.docx"), utf16);
  refused(from("anh-khac.docx"), "INVALID", /liên kết tới nơi khác/);
  refused(from("utf16.docx"), "INVALID", /mã hoá lạ/);
  writeFileSync(join(f.root, "macro2.docx"), template("", { "[Content_Types].xml": '<Types><Override PartName="/word/x.bin" ContentType="application/vnd.ms-office.vbaProject"/></Types>' }));
  refused(from("macro2.docx"), "INVALID", /macro/);
  refused(from("anh-ngoai.docx"), "INVALID", /liên kết tới nơi khác/);
  refused(from("macro.docx"), "INVALID", /macro/);
  refused(from("chu.docx"), "INVALID", /không phải file Word/);
  refused(from("mau.docx", "kh"), "FORBIDDEN", /khach_hang/);
  refused(from("khong.docx"), "NOT_FOUND", /khong\.docx/);
  refused(from("../kh/mau.docx"), "OUTSIDE_WORKSPACE", /\.\./);
  assert.equal(readdirSync(f.root).includes("ra.docx"), false);
});

// ---------- Excel ----------

const SHEETS: Sheet[] = [
  {
    name: "Chi phí", total: true,
    columns: [{ title: "Hạng mục" }, { title: "SL", type: "so" }, { title: "Ngày", type: "ngay" }, { title: "Số tiền", type: "tien", width: 20 }],
    rows: [["Điện", 2, "2026-12-23", 1200000], ["=HYPERLINK(\"x\")", "0.5", "05/01/2027", "300000"], ["+84 & <b>", null, null, null], [null, null, null, null], ["0123", 1, "1900-02-28", -5]],
  },
  { name: "Trống", columns: [{ title: "A" }], rows: [] },
];

test("excel: typed columns, real dates, money format, frozen filtered header, a total with its value", () => {
  const f = fixture();
  const r = create(f, "so.xlsx", { kind: "excel", sheets: SHEETS });
  assert.match(r.readback, /2 trang tính.*: 6, 1, đúng số/);
  wellFormed(f, "so.xlsx");
  assert.deepEqual(lines(f, "so.xlsx"), [
    "## Chi phí", "A1: Hạng mục | SL | Ngày | Số tiền", "A2: Điện | 2 | 2026-12-23 | 1200000", 'A3: =HYPERLINK("x") | 0.5 | 2027-01-05 | 300000',
    "A4: +84 & <b>", "A6: 0123 | 1 | 1900-02-28 | -5", "A7: Tổng cộng | 3.5 |  | 1499995", "## Trống", "A1: A",
  ]);
  const p = parts(f, "so.xlsx");
  const sheet = p.xml("xl/worksheets/sheet1.xml");
  assert.match(sheet, /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/);
  assert.match(sheet, /<autoFilter ref="A1:D6"\/>/);
  assert.match(sheet, /<col min="4" max="4" width="20" customWidth="1"\/>/);
  assert.match(sheet, /<c r="B7" s="6"><f>SUM\(B2:B6\)<\/f><v>3\.5<\/v><\/c>/);
  assert.match(sheet, /<c r="D7" s="7"><f>SUM\(D2:D6\)<\/f><v>1499995<\/v><\/c>/);
  assert.match(sheet, /<c r="C2" s="2"><v>46379<\/v><\/c>/, "a date is a number with a date format");
  assert.match(sheet, /<c r="A3" t="inlineStr" s="4"><is><t xml:space="preserve">=HYPERLINK/, "text that looks like a formula stays text");
  assert.equal((sheet.match(/<f>/g) ?? []).length, 2, "the only formulas are our totals");
  assert.match(p.xml("xl/styles.xml"), /quotePrefix="1"/);
  assert.match(p.xml("xl/workbook.xml"), /'Chi phí'!\$A\$1:\$D\$6/);
});

test("excel: names, values and sizes that would not open or would mislead are refused", () => {
  const f = fixture();
  const one = (over: Partial<Sheet>): Content => ({ kind: "excel", sheets: [{ name: "S", columns: [{ title: "a" }, { title: "n", type: "so" }, { title: "d", type: "ngay" }], rows: [["x", 1, "2026-01-01"]], ...over }] });
  const no = (content: Content, message: RegExp, code = "INVALID") => refused(() => create(f, "x.xlsx", content), code, message);
  for (const name of ["", " ", "a".repeat(32), "a/b", "a:b", "[x]", "a?", "'x", "History"]) no(one({ name }), /Tên trang tính/);
  no({ kind: "excel", sheets: [one({}), one({})].flatMap((c) => (c.kind === "excel" ? c.sheets : [])) }, /trùng tên/);
  no({ kind: "excel", sheets: [] }, /trang tính/);
  no(one({ columns: [] }), /cột/);
  no(one({ rows: [["x", "một", null]] }), /ô B2 \(cột "n"\)/);
  no(one({ rows: [["x", "1,5", null]] }), /dấu chấm thập phân/);
  no(one({ rows: [["x", Number.POSITIVE_INFINITY, null]] }), /ô B2/);
  no(one({ rows: [["x", 1, "31/02/2026"]] }), /ô C2/);
  no(one({ rows: [["x", 1, 45000]] }), /ô C2/);
  no(one({ rows: [["x", 1, null, "thừa"]] }), /4 giá trị/);
  no(one({ rows: [["[đã che]", 1, null]] }), /đã che/);
  no(one({ rows: [["a".repeat(32_768), 1, null]] }), /dài hơn/);
  no(one({ columns: [{ title: "a" }], rows: [["x"]], total: true }), /dòng tổng/);
  no(one({ rows: [], total: true }), /dòng tổng/);
  no(one({ rows: Array.from({ length: 70_000 }, () => ["x", 1, null]) }), /Quá 200000 ô/, "TOO_LARGE");
  refused(() => create(f, "x.docx", one({})), "INVALID", /\.xlsx/);
  assert.deepEqual(readdirSync(f.root), []);
});
