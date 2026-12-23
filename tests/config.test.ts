import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadWorkspaces } from "../src/core/config.ts";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "aio-config-")));
after(() => rmSync(base, { recursive: true, force: true }));
const one = join(base, "one");
const two = join(base, "two");
mkdirSync(one);
mkdirSync(two);
writeFileSync(join(base, "file.txt"), "x");

const yaml = join(base, "workspaces.yaml");
const load = (text: string) => {
  writeFileSync(yaml, text);
  return loadWorkspaces(yaml);
};
const entry = (o: Record<string, string> = {}) => {
  const all = { ten: "a", duong_dan: `'${one}'`, quyen: "[doc]", nhan: "noi_bo", ...o };
  return `- ${Object.entries(all).filter(([, v]) => v !== "").map(([k, v]) => `${k}: ${v}`).join("\n  ")}\n`;
};
/** The whole call fails, with a message that names the entry and the problem. */
const refused = (text: string, message: RegExp) => assert.throws(() => load(text), { code: "INVALID", message }, text);

test("missing file and empty file give an empty list", () => {
  assert.deepEqual(loadWorkspaces(join(base, "nope.yaml")), []);
  assert.deepEqual(load(""), []);
  assert.deepEqual(load("# chỉ có ghi chú\n"), []);
  assert.deepEqual(load("[]"), []);
});

test("valid entries", () => {
  assert.deepEqual(load(entry() + entry({ ten: "b", duong_dan: `'${two}'`, quyen: "[doc, sua]", nhan: "khach_hang" })), [
    { name: "a", path: one, rights: ["doc"], label: "noi_bo" },
    { name: "b", path: two, rights: ["doc", "sua"], label: "khach_hang" },
  ]);
});

test("strict shape: each mistake names its entry", () => {
  refused("ten: a\n", /danh sách/);
  refused("- ten: [a\n", /YAML/);
  refused("- just-text\n", /mục số 1/);
  refused(entry() + "  extra: 1\n", /mục "a": khoá lạ extra/);
  refused(entry({ nhan: "" }), /mục "a": thiếu nhan/);
  refused(entry({ quyen: "" }), /thiếu quyen/);
  refused(entry({ ten: "" }), /mục số 1: thiếu ten/);
  refused(entry({ ten: "'  '" }), /ten phải/);
  for (const quyen of ["doc", "[]", "[xoa]", "[doc, doc]"]) refused(entry({ quyen }), /quyen/);
  refused(entry({ nhan: "mat" }), /nhan phải/);
  refused(entry({ ten: "Tài Liệu" }) + entry({ ten: "tai lieu", duong_dan: `'${two}'` }), /"tai lieu": tên trùng/);
});

test("folders: must exist and be a local directory", () => {
  refused(entry({ duong_dan: `'${join(base, "gone")}'` }), /mục "a": không thấy thư mục/);
  refused(entry({ duong_dan: `'${join(base, "file.txt")}'` }), /không thấy thư mục/);
  for (const d of ["one", ".\\one", "\\\\server\\share", "\\\\?\\C:\\Windows", "C:Windows"])
    refused(entry({ duong_dan: `'${d}'` }), /đường dẫn đầy đủ/);
});

test("optional map stays strict, permits missing children and rejects paths outside the root", () => {
  const part = { duong_dan: "missing/file", chua: "Ghi chú", vai_tro: "nguon" };
  const mapped = (props: object) => JSON.stringify([{ ten: "a", duong_dan: one, quyen: ["doc"], nhan: "noi_bo", ...props }]);
  assert.deepEqual(load(mapped({ ngan: [part] }))[0]!.ngan, [part]);
  for (const field of ["chua", "dung_khi"]) {
    for (const value of ["  ", "a\nb", 3, null]) {
      refused(mapped({ [field]: value }), new RegExp(field));
      refused(mapped({ ngan: [{ ...part, [field]: value }] }), new RegExp(field));
    }
  }
  for (const phan_hanh of ["code", ["lạ"], null]) refused(mapped({ phan_hanh }), /phan_hanh/);
  for (const ngan of [null, "file", [{}], [{ ...part, source: true }], [{ ...part, vai_tro: "khac" }]])
    refused(mapped({ ngan }), /ngan/);
  symlinkSync(two, join(one, "escape"), "junction");
  for (const duong_dan of [".", "..", "src/../file", "..\\file", two, "C:file", "/foo", "\\\\server\\share", "escape/missing"])
    refused(mapped({ ngan: [{ ...part, duong_dan }] }), /duong_dan/);
});

test("too wide or secret roots are refused", () => {
  const drive = parse(homedir()).root;
  refused(entry({ duong_dan: `'${drive}'` }), /gốc ổ đĩa/);
  refused(entry({ duong_dan: `'${homedir()}'` }), /chính thư mục người dùng/);
  refused(entry({ duong_dan: `'${homedir().toUpperCase()}\\'` }), /chính thư mục người dùng/);
  refused(entry({ duong_dan: `'${dirname(homedir())}'` }), /chứa cả thư mục người dùng/);
  const hidden = join(base, ".aws", "x");
  mkdirSync(hidden, { recursive: true });
  refused(entry({ duong_dan: `'${hidden}'` }), /bí mật/);
  symlinkSync(hidden, join(base, "innocent"), "junction");
  refused(entry({ duong_dan: `'${join(base, "innocent")}'` }), /bí mật/);
});

test("the example file has two made-up entries that load once their folders exist", () => {
  const example = readFileSync(fileURLToPath(new URL("../config/workspaces.example.yaml", import.meta.url)), "utf8");
  assert.doesNotMatch(example, /mcp_projectos|bravo|gwr|erp/i);
  assert.throws(() => load(example), { code: "INVALID", message: /không thấy thư mục/ });
  const list = load(example.replace("C:\\ViDu\\TaiLieuMau", one).replace("C:\\ViDu\\DuAnThu", two));
  assert.deepEqual(list.map((w) => [w.name, w.path, w.label]), [["tai-lieu-mau", one, "ca_nhan"], ["du-an-thu", two, "noi_bo"]]);
});

test("a local-looking path that really leads to the network is refused", (t) => {
  const real = realpathSync.native;
  t.mock.method(realpathSync, "native", ((p: string) =>
    String(p).toLowerCase() === one.toLowerCase() ? "\\\\server\\share\\du-an" : real(p)) as typeof realpathSync.native);
  refused(entry(), /mục "a": .*mạng/);
});
