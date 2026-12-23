import assert from "node:assert/strict";
import { test } from "node:test";
import { indexText, logEvent, mutate } from "../src/core/db.ts";
import { fold, ftsQuery, maskSecrets } from "../src/core/text.ts";
import { parseWhen, sayWhen, vnDay, whenEnd } from "../src/core/time.ts";
import { makeCtx, T0 } from "./helpers.ts";

test("fold strips marks and đ", () => assert.equal(fold("  Đơn Hàng\nđã Duyệt "), "don hang da duyet"));
test("fts finds unaccented and survives operators", () => {
  const c = makeCtx();
  indexText(c, "note", "n1", "Kiểm tra xuất PDF đơn hàng");
  const q = (s: string) => c.db.prepare("SELECT ref FROM search_fts WHERE search_fts MATCH ?").all(ftsQuery(s)!).length;
  assert.equal(q("don hang"), 1);
  assert.equal(q('PDF" OR NOT ('), 0);
  assert.equal(ftsQuery("?!"), null);
});
test("op_id replays, and rejects a different request", () => {
  const c = makeCtx(); let n = 0;
  const run = (x: number) => mutate(c, "t", { op_id: "a", x } as { op_id: string }, () => ({ n: ++n }));
  assert.deepEqual(run(1), { n: 1 }); assert.deepEqual(run(1), { n: 1 }); assert.equal(n, 1);
  assert.throws(() => run(2), { code: "OP_ID_REUSED" });
});
test("failed mutation leaves nothing behind", () => {
  const c = makeCtx();
  assert.throws(() => mutate(c, "t", { op_id: "b" }, () => { logEvent(c, "t", null, "x"); throw new Error("boom"); }));
  assert.equal((c.db.prepare("SELECT count(*) n FROM event").get() as { n: number }).n, 0);
  assert.deepEqual(mutate(c, "t", { op_id: "b" }, () => 1), 1);
});
test("event log is append-only", () => {
  const c = makeCtx(); logEvent(c, "t", null, "x");
  assert.throws(() => c.db.exec("DELETE FROM event")); assert.throws(() => c.db.exec("UPDATE event SET tool='y'"));
});
test("times are Vietnamese", () => {
  assert.equal(parseWhen("2026-12-24T14:00"), "2026-12-24T07:00:00.000Z");
  assert.equal(sayWhen(parseWhen("2026-12-24T14:00"), T0), "14h thứ Năm, 24/12");
  assert.equal(sayWhen("2027-01-04", T0), "thứ Hai, 04/01/2027");
  assert.equal(vnDay(Date.parse("2026-12-23T17:30:00Z")), "2026-12-24");
  assert.equal(vnDay(whenEnd("2026-12-24")), "2026-12-24");
  for (const s of ["2026-02-30", "mai", "2026-12-24 14:00", "2026-12-24T25:00"]) assert.throws(() => parseWhen(s), { code: "INVALID" });
});
test("secrets are masked", () => {
  const s = maskSecrets("mật khẩu: abc123, token=xyz; khoá sk-abcdefghijklmnopqrstu và chữ thường");
  assert.ok(!/abc123|xyz|sk-abc/.test(s)); assert.match(s, /chữ thường/);
});

test("secrets in config files are masked, line count kept", () => {
  for (const t of [`{ "password": "abc123" }`, `'password': 'abc123'`, `"DbPassword": "abc123",`, "SECRET_KEY=abc123", "export AWS_SECRET_ACCESS_KEY=abc123",
    "Server=x;User Id=sa;Password=abc123;", "postgres://u:abc123@host/db", "access_token: abc123", "mật khẩu là abc123", "mật khâu: abc123", "mat khau = abc123"]) assert.ok(!maskSecrets(t).includes("abc123"), t);
  for (const t of ["max_tokens: 100", "tokenize='unicode61'", "http://host:8080/a", "password:\nabc"]) assert.equal(maskSecrets(t), t);
  const pem = "a\n-----BEGIN PRIVATE KEY-----\nxx\nyy\n-----END PRIVATE KEY-----\nb";
  assert.equal(maskSecrets(pem).split("\n").length, pem.split("\n").length); assert.ok(!maskSecrets(pem).includes("xx"));
  assert.equal(maskSecrets(maskSecrets("password = abc123")), "password = [đã che]");
  const t0 = performance.now(); maskSecrets("a".repeat(300_000)); maskSecrets("password".repeat(30_000)); assert.ok(performance.now() - t0 < 1000);
});

test("masking leaves source code and ordinary sentences readable", () => {
  for (const t of ["function f(token: string) {}", "const pwd = process.cwd();", "token: input.token,", 'const passwordLabel = "Mật khẩu";', "mật khẩu làm gì", "mật khẩu là gì",
    "check password later", 'password: null']) assert.equal(maskSecrets(t), t);
  const code = 'const h = "-----BEGIN RSA PRIVATE KEY-----";\nconst a = 1;\nconst e = "-----END RSA PRIVATE KEY-----";\n';
  assert.match(maskSecrets(code), /const a = 1;/);
  for (const t of ["-----BEGIN PRIVATE KEY-----\nMIIabc\nxyz", "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,AB\n\nMIIabc\n-----END RSA PRIVATE KEY-----",
    '"key": "-----BEGIN PRIVATE KEY-----\\nMIIabc\\n-----END PRIVATE KEY-----\\n"', "password: string123", "token = nullable9", "password=Pa$$(w0rd"]) assert.ok(!/MIIabc|string123|nullable9|w0rd/.test(maskSecrets(t)), t);
});
