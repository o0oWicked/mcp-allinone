import assert from "node:assert/strict";
import fs, { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, mock, test, type TestContext } from "node:test";
import { fileRead, workspaceInspect, type InspectInput } from "../src/adapters/files.ts";
import { sha256 } from "../src/core/db.ts";
import type { Workspace } from "../src/core/types.ts";
import { as, LOCAL, makeCtx, PHONE } from "./helpers.ts";

const temps: string[] = [];
after(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function put(root: string, path: string, content: string | Uint8Array = "x\n"): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
/** base/root is the workspace; base/outside is what must stay unreachable. */
function fixture(files: Record<string, string | Uint8Array> = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "aio-files-")));
  temps.push(base);
  const root = join(base, "root");
  const outside = join(base, "outside");
  mkdirSync(root);
  put(outside, "o.txt", "OUTSIDE-CONTENT\n");
  for (const [p, c] of Object.entries(files)) put(root, p, c);
  const ws: Workspace = { name: "du-an", path: root, rights: ["doc"], label: "noi_bo" };
  return { base, root, outside, ctx: makeCtx({ workspaces: [ws] }) };
}
type F = ReturnType<typeof fixture>;
const read = (f: F, path: string, extra: { from_line?: number; to_line?: number } = {}) =>
  fileRead(f.ctx, { files: [{ workspace: "du-an", path, ...extra }] }).files[0]!;
const inspect = (f: F, input: InspectInput = {}) => workspaceInspect(f.ctx, { workspace: "du-an", ...input });
const names = (f: F, input: InspectInput = {}) => inspect(f, input).entries!.map((e) => e.path);

test("a phone is stopped by its label ceiling and by nothing else", () => {
  const f = fixture({ "a.txt": "a" });
  const phone = as(f.ctx, PHONE);
  assert.equal(fileRead(phone, { files: [{ workspace: "du-an", path: "a.txt" }] }).files[0]!.text, "a");
  f.ctx.workspaces[0]!.label = "khach_hang";
  assert.deepEqual(workspaceInspect(phone, {}).workspaces, []);
  assert.throws(() => workspaceInspect(phone, { workspace: "du-an" }), { code: "NOT_FOUND" });
  assert.throws(() => fileRead(phone, { files: [{ workspace: "du-an", path: "a.txt" }] }), { code: "NOT_FOUND" });
});

test("workspace list hides higher labels and counts them; rights are enforced", () => {
  const f = fixture({ "a.txt": "a" });
  f.ctx.workspaces.push(
    { name: "khach", path: f.outside, rights: ["doc"], label: "khach_hang" },
    { name: "chi-sua", path: f.outside, rights: ["sua"], label: "noi_bo" },
  );
  const low = as(f.ctx, { ...LOCAL, maxLabel: "noi_bo" });
  const r = workspaceInspect(low, {});
  assert.deepEqual(r.workspaces!.map((w) => w.name), ["du-an", "chi-sua"]);
  assert.equal(r.workspaces![0]!.path, f.root);
  assert.equal(r.omitted_count, 1);
  assert.equal(r.omitted_reason.length, 1);
  assert.throws(() => workspaceInspect(low, { workspace: "khach" }), (e: Error & { code: string }) =>
    e.code === "NOT_FOUND" && !e.message.includes(f.outside));
  const said = (workspace: string) => { try { workspaceInspect(low, { workspace }); return ""; } catch (e) { return (e as Error).message.replace(workspace, "?"); } };
  assert.equal(said("khach"), said("nope"), "a hidden name is answered like one that does not exist");
  assert.throws(() => fileRead(low, { files: [{ workspace: "khach", path: "o.txt" }] }), { code: "NOT_FOUND" });
  assert.throws(() => workspaceInspect(low, { workspace: "chi-sua" }), { code: "FORBIDDEN" });
  assert.throws(() => workspaceInspect(low, { workspace: "nope" }), { code: "NOT_FOUND" });
  assert.throws(() => workspaceInspect(low, { query: "x" }), { code: "INVALID" });
  assert.equal(workspaceInspect(f.ctx, { workspace: "DU-AN" }).entries!.length, 1);
});

test("path forms that could point elsewhere are refused", () => {
  const f = fixture({ "notes.md": "n", "src/a.ts": "a" });
  const bad = [
    "C:\\Windows\\win.ini", join(f.root, "notes.md"), "/notes.md", "\\notes.md", "\\\\server\\share\\x", "\\\\?\\C:\\x", "//?/C:/x",
    "C:notes.md", "notes.md:stream", "notes.md::$DATA", "src:$I30:$INDEX_ALLOCATION",
    "..", "../outside/o.txt", "..\\outside\\o.txt", "src/../../outside/o.txt", "src/..",
    "NUL", "nul.txt", "src/con", "COM1", "lpt9.log", "aux .md", "CONIN$", "COM¹",
    "notes.md.", "notes.md ", "src./a.ts", "src /a.ts", "a*b", "a?b", "a|b", "a\u0000b",
  ];
  for (const p of bad) {
    assert.throws(() => read(f, p), { code: "OUTSIDE_WORKSPACE" }, `read ${JSON.stringify(p)}`);
    assert.throws(() => inspect(f, { path: p }), { code: "OUTSIDE_WORKSPACE" }, `inspect ${JSON.stringify(p)}`);
  }
  assert.equal(read(f, "src\\a.ts").path, "src/a.ts");
  assert.equal(read(f, "./src//a.ts").text, "a");
  assert.equal(read(f, "SRC/A.TS").path, "src/a.ts");
  assert.deepEqual(names(f, { path: "." }), ["notes.md", "src"]);
});

test("junctions that leave the root are refused and never followed; inside ones work", () => {
  const f = fixture({ "src/a.ts": "const a = 1;\n" });
  symlinkSync(f.outside, join(f.root, "jout"), "junction");
  symlinkSync(join(f.root, "src"), join(f.root, "jin"), "junction");
  for (const p of ["jout/o.txt", "jout/missing.txt", "jout/missing/deeper.txt"])
    assert.throws(() => read(f, p), { code: "OUTSIDE_WORKSPACE" }, p);
  assert.throws(() => inspect(f, { path: "jout" }), { code: "OUTSIDE_WORKSPACE" });
  assert.equal(read(f, "jin/a.ts").path, "src/a.ts");
  assert.throws(() => read(f, "jin/missing.ts"), { code: "NOT_FOUND" });

  assert.deepEqual(inspect(f).entries!.map((e) => [e.path, e.type]), [["jin", "lien_ket"], ["jout", "lien_ket"], ["src", "thu_muc"]]);
  const found = inspect(f, { query: "OUTSIDE-CONTENT" });
  assert.deepEqual(found.matches, []);
  assert.equal(found.omitted_count, 2);
  assert.deepEqual(names(f, { glob: "*" }), ["src/a.ts"]);
});

test("a sibling folder sharing the root's name prefix is outside", () => {
  const f = fixture();
  put(join(f.base, "root-evil"), "e.txt");
  symlinkSync(join(f.base, "root-evil"), join(f.root, "j"), "junction");
  assert.throws(() => read(f, "j/e.txt"), { code: "OUTSIDE_WORKSPACE" });
});

test("a file symlink that leaves the root is refused", (t: TestContext) => {
  const f = fixture();
  try {
    symlinkSync(join(f.outside, "o.txt"), join(f.root, "link.txt"), "file");
  } catch {
    return t.skip("Windows không cho tạo symlink file khi thiếu quyền");
  }
  assert.throws(() => read(f, "link.txt"), { code: "OUTSIDE_WORKSPACE" });
});

test("a hard link is refused: it can be a second name of an outside file", () => {
  const f = fixture();
  linkSync(join(f.outside, "o.txt"), join(f.root, "hard.txt"));
  assert.throws(() => read(f, "hard.txt"), { code: "OUTSIDE_WORKSPACE" });
  assert.deepEqual(inspect(f, { query: "OUTSIDE-CONTENT" }).matches, []);
});

/** Runs `before` right before files.ts opens the file, the moment between check and read. */
function onOpen(before: () => void, andAfter: () => void = () => {}): void {
  const real = fs.openSync;
  let armed = true;
  mock.method(fs, "openSync", ((...args: Parameters<typeof fs.openSync>) => {
    if (!armed) return real(...args);
    armed = false;
    before();
    const fd = real(...args);
    andAfter();
    return fd;
  }) as typeof fs.openSync);
  syncBuiltinESMExports();
}

test("a folder swapped for a junction between check and open is caught", (t: TestContext) => {
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const restore of [false, true]) {
    const f = fixture({ "dir/o.txt": "inside\n" });
    const dir = join(f.root, "dir");
    let swapped = false;
    onOpen(
      () => {
        renameSync(dir, `${dir}-bak`);
        symlinkSync(f.outside, dir, "junction");
        swapped = true;
      },
      () => {
        if (!restore) return;
        rmdirSync(dir);
        renameSync(`${dir}-bak`, dir);
      },
    );
    assert.throws(() => read(f, "dir/o.txt"), { code: "OUTSIDE_WORKSPACE" }, `restore=${restore}`);
    assert.ok(swapped, "the swap must really have happened");
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

const SECRETS = [
  ".env", ".env.local", "prod.env", "server.pem", "tls.KEY", "cert.pfx", "cert.p12", "id_rsa", "id_rsa.pub", "id_ed25519",
  "credentials.json", "my-secret-notes.txt", "Secrets/plain.txt", "auth.json", ".npmrc", ".netrc", "_netrc",
  ".git/config", ".git/modules/x/config", ".ssh/known_hosts", ".aws/config", ".codex/x.toml", ".claude/settings.json",
  ".gemini/x", "deep/er/.env",
];

test("secret files are not readable, listed or searched", () => {
  const f = fixture(Object.fromEntries(SECRETS.map((p) => [p, "needle\n"])));
  put(f.root, ".env.example", "needle=example\n");
  put(f.root, ".git/HEAD", "ref\n");
  for (const p of SECRETS) {
    assert.throws(() => read(f, p), { code: "SECRET_FILE" }, p);
    assert.throws(() => read(f, p.toUpperCase()), { code: "SECRET_FILE" }, p.toUpperCase());
  }
  assert.throws(() => read(f, "no/such/.env"), { code: "SECRET_FILE" });
  assert.throws(() => inspect(f, { path: ".ssh" }), { code: "SECRET_FILE" });
  assert.equal(read(f, ".env.example").text, "needle=example\n");

  const top = inspect(f);
  assert.deepEqual(top.entries!.map((e) => e.path), [".env.example", ".git", "deep"]);
  assert.ok(top.omitted_count > 0);
  assert.match(top.omitted_reason.join(), /bí mật/);
  assert.deepEqual(names(f, { path: ".git" }), [".git/HEAD", ".git/modules"]);
  assert.deepEqual(inspect(f, { query: "needle" }).matches!.map((m) => m.path), [".env.example"]);
  assert.deepEqual(names(f, { glob: "**/*" }).filter((p) => /env$|pem|secret/i.test(p)), []);
});

test("8.3 short names do not get around the secret rules or the walls", (t: TestContext) => {
  const f = fixture({ ".env": "A=1", "my-secret-notes.txt": "x", ".claude/settings.json": "{}", "a-long-folder-name/b.txt": "b" });
  try {
    realpathSync.native(join(f.root, "ENV~1"));
  } catch {
    return t.skip("ổ đĩa không tạo tên ngắn 8.3");
  }
  for (const p of ["ENV~1", "MY-SEC~1.TXT", "CLAUDE~1/settings.json"]) assert.throws(() => read(f, p), { code: "SECRET_FILE" }, p);
  assert.equal(read(f, "A-LONG~1/b.txt").path, "a-long-folder-name/b.txt");
});

test("an innocent-looking junction to a secret folder is still secret", () => {
  const f = fixture({ ".ssh/known_hosts": "needle\n" });
  symlinkSync(join(f.root, ".ssh"), join(f.root, "docs"), "junction");
  assert.throws(() => read(f, "docs/known_hosts"), { code: "SECRET_FILE" });
  assert.throws(() => inspect(f, { path: "docs" }), { code: "SECRET_FILE" });
});

test("a root inside a credential folder is unreadable even if it got into the context", () => {
  const f = fixture({ ".claude/x/a.txt": "a" });
  f.ctx.workspaces[0]!.path = join(f.root, ".claude", "x");
  assert.throws(() => read(f, "a.txt"), { code: "SECRET_FILE" });
});

test("secrets inside ordinary files are masked, line numbers kept, and said so", () => {
  const text = [
    "host = example",
    "password = hunter2abc",
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEpAIBAAKCAQEAkeymaterial",
    "-----END RSA PRIVATE KEY-----",
    '{"DbPassword": "json-value"}',
    "SECRET_KEY=env-value",
    "tail",
  ].join("\n");
  const f = fixture({ "app.conf": text, "plain.txt": "nothing here\n" });
  const r = fileRead(f.ctx, { files: [{ workspace: "du-an", path: "app.conf" }, { workspace: "du-an", path: "plain.txt" }] });
  const conf = r.files[0]!;
  assert.doesNotMatch(conf.text, /hunter2abc|keymaterial|json-value|env-value/);
  assert.equal(conf.total_lines, 8);
  assert.equal(conf.text.split("\n").length, 8);
  assert.equal(conf.text.split("\n")[7], "tail");
  assert.equal(conf.masked, true);
  assert.equal(r.files[1]!.masked, undefined);
  assert.match(r.omitted_reason.join(), /đã che/);
  assert.equal(r.omitted_count, 0);
  assert.equal(conf.hash, sha256(Buffer.from(text)));

  // A range starting inside the key block must not show key material.
  assert.doesNotMatch(read(f, "app.conf", { from_line: 4, to_line: 4 }).text, /keymaterial/);
  for (const q of ["hunter2", "keymaterial", "env-value"]) assert.deepEqual(inspect(f, { query: q }).matches, [], q);
  const hit = inspect(f, { query: "password =" });
  assert.deepEqual(hit.matches, [{ path: "app.conf", line: 2, text: "password = [đã che]", masked: true }]);
  assert.match(hit.omitted_reason.join(), /đã che/);
});

test("line ranges, next_line, CRLF, empty file and the hash of the whole file", () => {
  const f = fixture({ "a.txt": "one\r\ntwo\r\nthree\r\n", "empty.txt": "" });
  const all = read(f, "a.txt");
  assert.deepEqual([all.total_lines, all.from_line, all.to_line, all.next_line], [3, 1, 3, undefined]);
  const mid = read(f, "a.txt", { from_line: 2, to_line: 2 });
  assert.deepEqual([mid.text, mid.next_line, mid.hash], ["two\r\n", 3, all.hash]);
  const past = read(f, "a.txt", { from_line: 9 });
  assert.deepEqual([past.text, past.from_line, past.to_line, past.next_line], ["", 9, 8, undefined]);
  const empty = read(f, "empty.txt");
  assert.deepEqual([empty.total_lines, empty.to_line, empty.text], [0, 0, ""]);
  for (const r of [{ from_line: 0 }, { from_line: 1.5 }, { from_line: 3, to_line: 2 }])
    assert.throws(() => read(f, "a.txt", r), { code: "INVALID" });
});

test("200 KB of text per call, whole lines, and an overlong line can be passed over", () => {
  const line = `${"a".repeat(1023)}\n`;
  const f = fixture({ "big.txt": line.repeat(300), "small.txt": "s\n", "wide.txt": `top\n${"w".repeat(300 * 1024)}\nbottom\n` });
  const r = fileRead(f.ctx, { files: [{ workspace: "du-an", path: "big.txt" }, { workspace: "du-an", path: "small.txt" }] });
  assert.deepEqual([r.files[0]!.to_line, r.files[0]!.next_line, r.files[0]!.total_lines], [200, 201, 300]);
  assert.equal(Buffer.byteLength(r.files[0]!.text), 200 * 1024);
  assert.deepEqual([r.files[1]!.text, r.files[1]!.next_line], ["", 1]);
  assert.equal(r.omitted_count, 2);
  assert.equal(r.omitted_reason.length, 2);
  assert.equal(read(f, "big.txt", { from_line: 201 }).next_line, undefined);

  const first = read(f, "wide.txt");
  assert.deepEqual([first.text, first.next_line], ["top\n", 2]);
  const second = fileRead(f.ctx, { files: [{ workspace: "du-an", path: "wide.txt", from_line: 2 }] });
  assert.deepEqual([second.files[0]!.text, second.files[0]!.next_line], ["", 3]);
  assert.match(second.omitted_reason.join(), /dài hơn 200 KB/);
  assert.equal(read(f, "wide.txt", { from_line: 3 }).text, "bottom\n");
});

test("encodings: UTF-8 with or without BOM and UTF-16 with BOM are read; the rest is refused", () => {
  const s = "Đơn hàng\nđã duyệt\n";
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(s, "utf16le").swap16()]);
  const f = fixture({
    "u8.txt": s, "bom.txt": `\uFEFF${s}`, "le.txt": le, "be.txt": be,
    "bin.dat": Buffer.from([1, 0, 2, 3]), "latin.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20]),
    "u32.txt": Buffer.from([0xff, 0xfe, 0, 0, 0x61, 0, 0, 0]), "odd.txt": Buffer.from([0xff, 0xfe, 0x61]),
  });
  for (const p of ["u8.txt", "bom.txt", "le.txt", "be.txt"]) assert.equal(read(f, p).text, s, p);
  assert.throws(() => read(f, "bin.dat"), { code: "INVALID", message: /nhị phân/ });
  for (const p of ["latin.txt", "u32.txt", "odd.txt"]) assert.throws(() => read(f, p), { code: "INVALID", message: /mã hoá/ }, p);
  const found = inspect(f, { query: "ĐÃ DUYỆT" });
  assert.equal(found.matches!.length, 4);
  assert.equal(found.omitted_count, 4);
});

test("one unreadable file in a batch is reported alone and the others are still read", () => {
  const f = fixture({ "a.txt": "a\n", "goi.rar": Buffer.from("Rar!\x1a\x07\x01\x00", "latin1"), "b.txt": "b\n", ".env": "KEY=SECRET-CONTENT\n" });
  const ask = (...paths: string[]) => fileRead(f.ctx, { files: paths.map((path) => ({ workspace: "du-an", path })) });
  const r = ask("a.txt", "goi.rar", ".env", "missing.txt", "../outside/o.txt", "b.txt");
  assert.deepEqual(r.files.map((x) => [x.path, x.text]), [["a.txt", "a\n"], ["b.txt", "b\n"]]);
  assert.deepEqual(r.errors!.map((x) => [x.path, x.code]), [["goi.rar", "INVALID"], [".env", "SECRET_FILE"],
    ["missing.txt", "NOT_FOUND"], ["../outside/o.txt", "OUTSIDE_WORKSPACE"]]);
  assert.match(r.errors![0]!.message, /\.rar/);
  assert.equal(r.omitted_count, 4);
  const shown = JSON.stringify(r);
  for (const hidden of ["SECRET-CONTENT", "OUTSIDE-CONTENT", f.base, JSON.stringify(f.base).slice(1, -1)]) assert.ok(!shown.includes(hidden), hidden);

  assert.equal(ask("a.txt", "b.txt").errors, undefined);
  assert.throws(() => ask("goi.rar"), { code: "INVALID", message: /\.rar/ });
  assert.throws(() => ask("goi.rar", "missing.txt"), { code: "INVALID", message: /\.rar.*missing\.txt/ });
});

test("limits of one read call and errors that carry no absolute path", () => {
  const f = fixture({ "a.txt": "a", "d/x.txt": "x" });
  const one = { workspace: "du-an", path: "a.txt" };
  assert.throws(() => fileRead(f.ctx, { files: [] }), { code: "INVALID" });
  assert.throws(() => fileRead(f.ctx, { files: Array(11).fill(one) }), { code: "INVALID" });
  assert.equal(fileRead(f.ctx, { files: Array(10).fill(one) }).files.length, 10);
  assert.throws(() => read(f, "d"), { code: "INVALID" });
  for (const p of ["missing.txt", "a.txt/child"])
    assert.throws(() => read(f, p), (e: Error & { code: string }) => e.code === "NOT_FOUND" && !e.message.includes(f.root), p);
  writeFileSync(join(f.root, "huge.txt"), Buffer.alloc(20 * 1024 * 1024 + 1, "a"));
  assert.throws(() => read(f, "huge.txt"), { code: "TOO_LARGE" });
  f.ctx.workspaces[0]!.path = join(f.base, "gone");
  assert.throws(() => read(f, "a.txt"), { code: "NOT_FOUND" });
});

test("listing, glob and content search", () => {
  const f = fixture({
    "readme.md": "Xin chào\n", "src/a.ts": "// TODO one\nconst x = 1;\n// todo two\n", "src/deep/b.ts": "nothing\n",
    "node_modules/m/i.ts": "todo\n", ".git/x.ts": "todo\n", "dist/d.ts": "todo\n", "Build/e.ts": "todo\n",
  });
  assert.deepEqual(inspect(f, { path: "src" }).entries, [
    { path: "src/a.ts", type: "tep", size: 37 },
    { path: "src/deep", type: "thu_muc" },
  ]);
  assert.deepEqual(names(f, { path: "src/a.ts" }), ["src/a.ts"]);

  const all = inspect(f, { glob: "*.ts" });
  assert.deepEqual(all.entries!.map((e) => e.path), ["src/a.ts", "src/deep/b.ts"]);
  assert.equal(all.omitted_count, 4);
  assert.deepEqual(names(f, { glob: "src/*.ts" }), ["src/a.ts"]);
  assert.deepEqual(names(f, { path: "src", glob: "deep/**" }), ["src/deep/b.ts"]);
  assert.deepEqual(names(f, { glob: "*.{md,TS}", limit: 1 }), ["readme.md"]);
  assert.match(inspect(f, { glob: "*.ts", limit: 1 }).omitted_reason.join(), /đủ 1 kết quả/);
  assert.equal(inspect(f, { path: "node_modules", glob: "*.ts" }).entries!.length, 1);

  const hits = inspect(f, { query: "todo" });
  assert.deepEqual(hits.matches!.map((m) => [m.path, m.line, m.text]), [["src/a.ts", 1, "// TODO one"], ["src/a.ts", 3, "// todo two"]]);
  assert.equal(inspect(f, { query: "todo", path: "src/a.ts" }).matches!.length, 2);
  assert.equal(inspect(f, { query: "todo", glob: "*.md" }).matches!.length, 0);
  const capped = inspect(f, { query: "todo", limit: 1 });
  assert.equal(capped.matches!.length, 1);
  assert.match(capped.omitted_reason.join(), /đủ 1 kết quả/);
  assert.ok(capped.next);
  // NFC query against NFD text.
  put(f.root, "nfd.txt", "Xin chào".normalize("NFD"));
  assert.equal(inspect(f, { query: "chào", glob: "nfd.txt" }).matches!.length, 1);

  const listed = inspect(f, { limit: 2 });
  assert.equal(listed.entries!.length, 2);
  assert.ok(listed.omitted_count > 0);
  for (const bad of [{ limit: 0 }, { limit: 1001 }, { query: "a", limit: 501 }, { query: "" }, { glob: "" }])
    assert.throws(() => inspect(f, bad), { code: "INVALID" });
});

test("a scan stops at the time limit and says it is unfinished", () => {
  const f = fixture({ "a.txt": "x", "b.txt": "x", "c.txt": "x", "d.txt": "x" });
  let t = 0;
  f.ctx.now = () => (t += 900);
  for (const input of [{ query: "x" }, { glob: "*" }] as InspectInput[]) {
    const r = inspect(f, input);
    assert.ok((r.matches ?? r.entries)!.length < 4);
    assert.match(r.omitted_reason.join(), /quá 2 giây/);
    assert.match(r.next!, /Thu hẹp path/);
    assert.doesNotMatch(r.next!, /limit/);
  }
});

test("wide scans skip generated and project folders, but exact paths and ordinary data still work", () => {
  const skipped = [".cache", ".venv", "sub/.next", "sub/__pycache__", "pkg/runs", "pkg/references", "pkg/data", "repo/data"];
  const f = fixture({ "pkg/package.json": "{}", "repo/.git/HEAD": "ref", "data/n.txt": "yes",
    ...Object.fromEntries(skipped.map(d => [d + "/n.txt", "yes"])) });
  for (const input of [{ query: "yes" }, { glob: "*.txt" }]) {
    const r = inspect(f, input);
    assert.deepEqual((r.entries ?? r.matches)!.map(e => e.path), ["data/n.txt"]);
    for (const path of skipped) {
      assert.ok(r.omitted_reason.join().includes(path));
      const exact = inspect(f, { ...input, path });
      assert.equal((exact.entries ?? exact.matches)!.length, 1);
    }
  }
});

test("text search stops at twenty hits without reporting a timeout", () => {
  const f = fixture({ "a.txt": "hit\n".repeat(25) });
  const r = inspect(f, { query: "hit" });
  assert.equal(r.matches!.length, 20);
  assert.match(r.omitted_reason.join(), /đủ 20 kết quả/);
  assert.doesNotMatch(r.omitted_reason.join(), /giây/);
  assert.match(r.next!, /limit/);
});

test("since sorts all scanned files before limiting, even within one minute", () => {
  const f = fixture({ "a.txt": "yes", "b.txt": "yes", "c.txt": "yes", "z.txt": "yes", "x.md": "yes" });
  for (const [i, name] of ["a", "b", "z", "c"].entries()) {
    const at = new Date(Date.UTC(2025, 0, 1, 0, 0, i));
    fs.utimesSync(join(f.root, name + ".txt"), at, at);
  }
  const input = { glob: "*.txt", since: "2025-01-01", limit: 2 };
  assert.deepEqual(names(f, input), ["c.txt", "z.txt"]);
  assert.deepEqual(inspect(f, { ...input, query: "yes" }).matches!.map(m => m.path), ["c.txt", "z.txt"]);
  assert.deepEqual(inspect(f, { path: "a.txt", query: "yes", since: "2025-01-02" }).matches, []);
});

test("a search stops at the byte limit and skips big files", () => {
  const mb = `needle\n${"a".repeat(1024 * 1024 - 7)}`;
  const f = fixture(Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`f${String(i).padStart(2, "0")}.txt`, mb])));
  put(f.root, "big.txt", `needle\n${mb}`);
  const r = inspect(f, { query: "needle", limit: 30 });
  assert.equal(r.matches!.length, 20);
  assert.match(r.omitted_reason.join(), /quá 20 MB/);
  assert.match(r.omitted_reason.join(), /lớn hơn 1 MB: 1/);
});

test("a walk stops at the entry limit", () => {
  const f = fixture();
  for (let i = 0; i < 5010; i++) writeFileSync(join(f.root, `f${i}.txt`), "");
  const r = inspect(f, { glob: "*.md" });
  assert.deepEqual(r.entries, []);
  assert.match(r.omitted_reason.join(), /quá 5000 mục/);
});

test("a root whose name changes length when lower-cased opens no sibling and no secret", () => {
  const f = fixture();
  // U+0130 lower-cases to two code units, which spell the name of a different NTFS folder.
  const root = join(f.base, "\u0130");
  const sibling = join(f.base, "i\u0307");
  put(sibling, "out.txt", "OUTSIDE-CONTENT\n");
  put(root, "a.txt", "a\n");
  put(root, ".env", "needle\n");
  put(root, ".ssh/known_hosts", "needle\n");
  symlinkSync(sibling, join(root, "j"), "junction");
  symlinkSync(join(root, ".ssh"), join(root, "docs"), "junction");
  f.ctx.workspaces[0]!.path = root;
  assert.throws(() => read(f, "j/out.txt"), { code: "OUTSIDE_WORKSPACE" });
  assert.throws(() => read(f, "docs/known_hosts"), { code: "SECRET_FILE" });
  assert.throws(() => read(f, ".env"), { code: "SECRET_FILE" });
  assert.equal(read(f, "a.txt").path, "a.txt");
  assert.deepEqual(names(f), ["a.txt", "docs", "j"]);
  assert.deepEqual(inspect(f, { query: "needle" }).matches, []);
});

test("a sibling that differs only by a character JavaScript folds together is outside", () => {
  const f = fixture();
  // KELVIN SIGN lower-cases to "k", but NTFS keeps the two folders apart.
  const sibling = join(f.base, "\u212A");
  const root = join(f.base, "k");
  put(sibling, "out.txt");
  mkdirSync(root);
  symlinkSync(sibling, join(root, "j"), "junction");
  f.ctx.workspaces[0]!.path = root;
  assert.throws(() => read(f, "j/out.txt"), { code: "OUTSIDE_WORKSPACE" });
});

/** The error code, so that "exists" and "does not exist" can be compared. */
function codeOf(f: F, path: string): string {
  try {
    read(f, path);
    return "ok";
  } catch (e) {
    return (e as { code: string }).code;
  }
}

test("a missing target behind a link answers exactly like an existing one", () => {
  const f = fixture({ ".ssh/known": "x", "src/a.ts": "a" });
  const link = (target: string, name: string) => symlinkSync(target, join(f.root, name), "junction");
  link(join(f.root, ".ssh"), "docs");
  link(join(f.base, "nowhere"), "dangling");
  link(join(f.root, "dangling"), "chain");
  link(join(f.base, "nowhere", "deeper"), "src/far");
  link(join(f.root, ".aws", "gone"), "cloud");
  link(join(f.root, "src", "gone"), "soon");

  assert.equal(codeOf(f, "docs/known"), "SECRET_FILE");
  assert.equal(codeOf(f, "docs/unknown"), "SECRET_FILE");
  assert.equal(codeOf(f, "docs/unknown/deeper"), "SECRET_FILE");
  assert.equal(codeOf(f, "cloud"), "SECRET_FILE");
  assert.equal(codeOf(f, "cloud/credentials"), "SECRET_FILE");
  for (const p of ["dangling", "dangling/x", "chain", "chain/x", "src/far", "src/far/x"])
    assert.equal(codeOf(f, p), "OUTSIDE_WORKSPACE", p);
  for (const p of ["soon", "soon/x", "src/missing", "src/a.ts/child", "missing/deep"])
    assert.equal(codeOf(f, p), "NOT_FOUND", p);
});

test("a missing 8.3-shaped name answers like a short name of a secret", (t: TestContext) => {
  const empty = fixture({ "a.txt": "a" });
  for (const p of ["ENV~1", "CLAUDE~1/probe.json", "ID_RSA~1", "deep/CREDEN~1.JSO"]) assert.equal(codeOf(empty, p), "SECRET_FILE", p);
  const f = fixture({ ".claude/x.json": "{}", "a-long-folder-name/b.txt": "b" });
  try {
    realpathSync.native(join(f.root, "CLAUDE~1"));
  } catch {
    return t.skip("ổ đĩa không tạo tên ngắn 8.3");
  }
  assert.equal(codeOf(f, "CLAUDE~1/x.json"), "SECRET_FILE");
  assert.equal(codeOf(f, "CLAUDE~1/probe.json"), "SECRET_FILE");
  assert.equal(codeOf(f, "A-LONG~1/missing.txt"), "NOT_FOUND");
});

test("every cut is counted, and only a cut suggests narrowing", () => {
  const files = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}.ts`, "password = x1y2z3\nneedle\n"]));
  const f = fixture(files);
  for (const input of [{ limit: 2 }, { glob: "*.ts", limit: 2 }, { query: "needle", limit: 2 }] as InspectInput[]) {
    const r = inspect(f, input);
    assert.ok(r.omitted_count > 0, JSON.stringify(input));
    assert.ok(r.next, JSON.stringify(input));
  }
  assert.equal(inspect(f, { limit: 2 }).omitted_count, 8);
  assert.match(inspect(f, { glob: "*.ts", limit: 2 }).omitted_reason.join(), /chưa biết/);

  const complete = inspect(f, { query: "password" });
  assert.equal(complete.matches!.length, 10);
  assert.match(complete.omitted_reason.join(), /đã che/);
  assert.deepEqual([complete.omitted_count, complete.next], [0, undefined]);

  let t = 0;
  f.ctx.now = () => (t += 900);
  for (const input of [{ query: "needle" }, { glob: "*.ts" }] as InspectInput[]) assert.ok(inspect(f, input).omitted_count > 0);
});

test("the time and entry limits also apply inside one directory", () => {
  const f = fixture(Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`s${i}.key`, ""])));
  let t = 0;
  f.ctx.now = () => (t += 10);
  for (const input of [{}, { glob: "*" }, { query: "x" }] as InspectInput[]) {
    const r = inspect(f, input);
    assert.match(r.omitted_reason.join(), /quá 2 giây/, JSON.stringify(input));
    assert.ok(r.omitted_count < 400);
  }
  const many = fixture();
  for (let i = 0; i < 5010; i++) writeFileSync(join(many.root, `f${i}.txt`), "");
  const listed = inspect(many);
  assert.match(listed.omitted_reason.join(), /quá 5000 mục/);
  assert.equal(listed.entries!.length, 200);
});

test("the time limit also stops draining a queue of empty directories", (t: TestContext) => {
  const f = fixture();
  for (let i = 0; i < 30; i++) mkdirSync(join(f.root, `d${i}`));
  let opened = 0;
  for (const name of ["opendirSync", "readdirSync"] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    mock.method(fs, name, (...args: unknown[]) => (opened++, real(...args)));
  }
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  f.ctx.now = () => (opened >= 2 ? 10_000 : 0);
  const r = inspect(f, { glob: "*" });
  assert.match(r.omitted_reason.join(), /quá 2 giây/);
  assert.ok(opened <= 3, `opened ${opened} directories after time ran out`);
});

test("glob also applies when path is one file", () => {
  const f = fixture({ "src/a.ts": "needle\n" });
  assert.deepEqual(names(f, { path: "src/a.ts", glob: "*.md" }), []);
  assert.deepEqual(inspect(f, { path: "src/a.ts", glob: "*.md", query: "needle" }).matches, []);
  assert.deepEqual(names(f, { path: "src/a.ts", glob: "*.ts" }), ["src/a.ts"]);
});

test("glob understands * ? ** and {a,b}, dot names included, and nothing else", () => {
  const f = fixture({ "a.ts": "", "ab.md": "", "src/b.ts": "", "src/x/y/c.ts": "", ".github/ci.yml": "", "[id].tsx": "", "+(a).txt": "" });
  const g = (glob: string) => names(f, { glob }).sort();
  assert.deepEqual(g("*.ts"), ["a.ts", "src/b.ts", "src/x/y/c.ts"]);
  assert.deepEqual(g("?.ts"), ["a.ts", "src/b.ts", "src/x/y/c.ts"]);
  assert.deepEqual(g("src/*.ts"), ["src/b.ts"]);
  assert.deepEqual(g("src/**"), ["src/b.ts", "src/x/y/c.ts"]);
  assert.deepEqual(g("**/c.ts"), ["src/x/y/c.ts"]);
  assert.deepEqual(g("src/**/c.ts"), ["src/x/y/c.ts"]);
  assert.deepEqual(g("./SRC\\**\\*.TS"), ["src/b.ts", "src/x/y/c.ts"]);
  assert.deepEqual(g("**/*.yml"), [".github/ci.yml"]);
  assert.deepEqual(g("{a,ab}.{ts,md}"), ["a.ts", "ab.md"]);
  assert.deepEqual(g("[id].tsx"), ["[id].tsx"]);
  assert.deepEqual(g("+(a).txt"), ["+(a).txt"]);
  assert.deepEqual(g("a"), []);
});

test("a hostile glob is answered quickly or refused", () => {
  const f = fixture({ [`${"a/".repeat(14)}p.ts`]: "", [`${"a".repeat(60)}!`]: "" });
  const started = performance.now();
  for (const glob of ["**/a*/".repeat(8) + "z", "**/a*/".repeat(30) + "z", "a*".repeat(40) + "b", "+(a|a)b", "*(*(a))b"])
    assert.deepEqual(names(f, { glob }), [], glob);
  for (const glob of ["{a,b}".repeat(22), "{a,b,c,d,e}{a,b,c,d,e}", "x".repeat(201)])
    assert.throws(() => inspect(f, { glob }), { code: "INVALID" }, glob);
  assert.deepEqual(names(f, { glob: "{1..3000000}" }), []);
  assert.ok(performance.now() - started < 2000, "took too long");
});

test("masking never drops code, header text or characters the file really has", () => {
  const code = [
    'const e = "Invalid password: ";',
    "const x = 1;",
    'const u = "alice";',
    'const h = "-----BEGIN RSA PRIVATE KEY-----";',
    "const a = 1;",
    "let t: &'static str = 'x'; // Token: 'static",
    "const icon = \"\uE000\";",
    "",
  ].join("\n");
  const f = fixture({ "a.ts": code, "open.txt": `password = "${"\n".repeat(80_000)}` });
  const out = read(f, "a.ts").text.split("\n");
  assert.equal(out.length, code.split("\n").length);
  for (const kept of ["const x = 1;", 'const u = "alice";', "const a = 1;", "const icon = \"\uE000\";"]) assert.ok(out.includes(kept), kept);
  assert.deepEqual(inspect(f, { query: "const x", glob: "a.ts" }).matches!.map((m) => m.line), [2]);
  const started = performance.now();
  assert.equal(read(f, "open.txt").total_lines, 80_000);
  assert.ok(performance.now() - started < 1500, "masking is not linear");
});

test("the excerpt of a long line still holds the match after characters that change length", () => {
  const f = fixture({ "long.txt": `${"\u0130".repeat(400)}NEEDLE${"z".repeat(400)}\n` });
  assert.match(inspect(f, { query: "needle" }).matches![0]!.text, /NEEDLE/);
});
