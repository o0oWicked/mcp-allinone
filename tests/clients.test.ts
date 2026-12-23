import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { clientCeiling, readCeiling, setClientCeiling } from "../src/core/clients.ts";
import { AioError } from "../src/core/errors.ts";

const root = mkdtempSync(join(tmpdir(), "aio-clients-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
/** A fresh AIO home, with clients.yaml holding `text` when given. */
function home(text?: string): string {
  const dir = join(root, String(++n));
  mkdirSync(join(dir, "config"), { recursive: true });
  if (text !== undefined) writeFileSync(join(dir, "config", "clients.yaml"), text);
  return dir;
}
const file = (dir: string) => readFileSync(join(dir, "config", "clients.yaml"), "utf8");

test("the ceiling is what the user wrote, and noi_bo for anything doubtful", () => {
  assert.equal(clientCeiling(home("chatgpt: khach_hang\n"), "chatgpt"), "khach_hang");
  assert.equal(clientCeiling(home("chatgpt: ca_nhan\n"), "chatgpt"), "ca_nhan", "lower than noi_bo is honoured");
  assert.equal(clientCeiling(home(), "chatgpt"), "noi_bo");
  assert.equal(clientCeiling(join(root, "no-such-home"), "chatgpt"), "noi_bo");
  for (const text of ["", "# chỉ ghi chú\n", "chatgpt: KHACH_HANG\n", "chatgpt: [khach_hang]\n", "chatgpt: khach_hang\nchatgpt: noi_bo\n",
    "- chatgpt: khach_hang\n", "chatgpt: khach_hang\nkhac: [\n", "chatgpt: khach_hang\n\t- hỏng\n", "khach_hang", "other: khach_hang\n"])
    assert.equal(clientCeiling(home(text), "chatgpt"), "noi_bo", JSON.stringify(text));
  for (const name of ["__proto__", "constructor", "toString", ""])
    assert.equal(clientCeiling(home("chatgpt: khach_hang\n"), name), "noi_bo", name);
});

test("a broken file is reported to the page, a missing one is not", () => {
  assert.equal(readCeiling(home(), "chatgpt").broken, null);
  assert.equal(readCeiling(home("chatgpt: noi_bo\n"), "chatgpt").broken, null);
  assert.match(readCeiling(home("chatgpt: [\n"), "chatgpt").broken!, /clients\.yaml/);
  assert.match(readCeiling(home("chatgpt: tat_ca\n"), "chatgpt").broken!, /clients\.yaml/);
});

test("saving keeps comments and other entries, and the previous file", () => {
  const dir = home("# ghi chú của anh\nchatgpt: noi_bo # điện thoại\nkhac: ca_nhan\n");
  setClientCeiling(dir, "chatgpt", "khach_hang", Date.parse("2026-12-23T03:00:00Z"));
  assert.match(file(dir), /# ghi chú của anh\nchatgpt: khach_hang # điện thoại\nkhac: ca_nhan\n/);
  assert.equal(clientCeiling(dir, "chatgpt"), "khach_hang");
  const kept = readdirSync(join(dir, "data", "settings-backup"));
  assert.equal(kept.length, 1);
  assert.match(kept[0]!, /^clients-20261223T1000/);
  assert.match(readFileSync(join(dir, "data", "settings-backup", kept[0]!), "utf8"), /chatgpt: noi_bo/);
});

test("saving creates the file, repairs a broken one and takes only the two choices", () => {
  for (const dir of [home(), home("chatgpt: [\n"), home("- a\n")]) {
    setClientCeiling(dir, "chatgpt", "khach_hang", 0);
    assert.equal(clientCeiling(dir, "chatgpt"), "khach_hang");
    assert.equal(readCeiling(dir, "chatgpt").broken, null);
  }
  const dir = home("chatgpt: noi_bo\n");
  for (const [name, label] of [["chatgpt", "cong_khai"], ["chatgpt", "x"], ["__proto__", "noi_bo"], ["a: b\nchatgpt", "noi_bo"]])
    assert.throws(() => setClientCeiling(dir, name!, label as "noi_bo", 0), (e) => e instanceof AioError && e.code === "INVALID", `${name} ${label}`);
  assert.equal(file(dir), "chatgpt: noi_bo\n");
});

test("the example file loads and starts at noi_bo", () => {
  const text = readFileSync(fileURLToPath(new URL("../config/clients.example.yaml", import.meta.url)), "utf8");
  const dir = home(text);
  assert.equal(readCeiling(dir, "chatgpt").broken, null);
  assert.equal(clientCeiling(dir, "chatgpt"), "noi_bo");
});
