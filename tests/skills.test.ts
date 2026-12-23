import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadSetup } from "../src/core/cards.ts";
import { loadPacks } from "../src/core/packs.ts";
import { instructions, skillGet, skillList } from "../src/core/skills.ts";
import { makeCtx } from "./helpers.ts";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "aio-skills-"));
  const previous = process.env.AIO_HOME;
  process.env.AIO_HOME = home;
  const ctx = makeCtx();
  t.after(() => {
    ctx.db.close();
    if (previous === undefined) delete process.env.AIO_HOME;
    else process.env.AIO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const dir = join(home, "packs", "code", "skills");
  function add(name: string, body: string, header = "name: " + name + "\ndescription: Khi kiểm thử") {
    const folder = join(dir, name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), ["---", header, "---", body, ""].join("\r\n"));
    return folder;
  }
  return { home, ctx, add, dir };
}

test("read only text, keep 150 lines, and list the templates of the skill", t => {
  const { home, add } = fixture(t);
  const body = ["[Mẫu](mau/one.txt)", ...Array(149).fill("x")].join("\n");
  const folder = add("ok-2", body);
  const ran = join(home, "executed");
  writeFileSync(join(folder, "run.mjs"), `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(ran)}, "oops");`);
  mkdirSync(join(folder, "mau"));
  const template = join(folder, "mau", "one.txt");
  writeFileSync(template, "Mẫu thử");
  assert.deepEqual(skillList({ pack: "code" }).skills, [{ name: "ok-2", pack: "code", description: "Khi kiểm thử" }]);
  assert.deepEqual(skillList({ pack: "chung" }).skills, []);
  const got = skillGet({ name: "ok-2" });
  assert.equal(got.body, body);
  assert.deepEqual(got.templates, [{ path: template }]);
  assert.equal(existsSync(ran), false);
});

test("bad metadata, excess lines and links fail individually and name the affected SKILL.md", t => {
  const { add, home, dir } = fixture(t);
  add("fine", "Đọc");
  add("bad_name", "Đọc");
  add("mismatch", "Đọc", "name: other\ndescription: Sai tên");
  add("syntax", "Đọc", "[oops");
  add("blank", "Đọc", "name: blank\ndescription: ' '");
  add("long", Array(151).fill("x").join("\n"));
  add("out", "[x](../other/file)");
  add("encoded", "[x](%2e%2e%2ffile)");
  add("ref", "[x][s]\n[s]: https://example.invalid");
  add("absolute", "[x](C:\\tmp\\file)");
  const outer = join(home, "outside");
  mkdirSync(outer);
  symlinkSync(outer, join(add("linked", "Đọc"), "mau"), "junction");
  symlinkSync(outer, join(dir, "redirect"), "junction");
  const file = join(outer, "file");
  writeFileSync(file, "data");
  linkSync(file, join(add("hard", "Đọc"), "alias"));
  const result = skillList({});
  assert.deepEqual(result.skills.map(s => s.name), ["fine"]);
  for (const name of ["bad_name", "mismatch", "syntax", "blank", "long", "out", "encoded", "ref", "absolute", "linked", "redirect", "hard"])
    assert.ok(result.omitted_reason.some(reason => reason.includes(join(name, "SKILL.md"))), name);
  assert.throws(() => skillGet({ name: "long" }), { code: "INVALID", message: /long.*SKILL.md/ });
  assert.throws(() => skillGet({ name: "../fine" }), { code: "INVALID" });
  assert.throws(() => skillGet({ name: "absent" }), { code: "NOT_FOUND" });
  assert.equal(skillGet({ name: "fine" }).body, "Đọc");
});

test("trade hints are optional validated words, never an automatic assignment", t => {
  const { home, add } = fixture(t);
  const packs = loadPacks(join(import.meta.dirname, "../packs"));
  assert.ok(packs.every(p => p.nhan_viec.length));
  assert.ok(packs.find(p => p.ma === "soan_thao")!.nhan_viec.includes("biên bản"));
  add("test", "Đọc");
  const root = join(home, "packs");
  const file = join(root, "code", "pack.yaml");
  const yaml = "ma: code\nten: Code\nnguon: [a]\nnho_rieng: [b]\nkiem: [c]\ngiong: [d]\n";
  writeFileSync(file, yaml);
  assert.deepEqual(loadPacks(root)[0]!.nhan_viec, []);
  writeFileSync(file, yaml + "nhan_viec: [kiểm thử]");
  assert.deepEqual(skillList({}).nhan_viec, { code: ["kiểm thử"] });
  assert.deepEqual(skillList({ pack: "chung" }).nhan_viec, {});
  writeFileSync(file, yaml + "nhan_viec: [42]");
  assert.throws(() => loadPacks(root), { code: "INVALID", message: /pack.yaml/ });
  assert.equal(skillList({}).skills[0]!.name, "test");
});

test("connect guidance is one text for every client and fits what clients keep of it", () => {
  const text = instructions(["- giay: Giấy tờ. Quyền: đọc"]);
  const long = instructions(Array(100).fill("Thư mục tiếng Việt"));
  const rules = long.slice(0, long.indexOf("Thư mục:"));
  assert.ok(Buffer.byteLength(rules) <= 2048);
  for (const rule of ["work_update", "work_close", "work_id", "op_id", "bằng chứng", "xem lại", "Bản nháp"])
    assert.ok(rules.includes(rule), rule);
  for (const term of ["work_open", "duong_di", "workspace_inspect", "git_changes", "agenda_get", "note_capture", "memory_record",
    "loi_di", "work_decide", "nguyên văn", "MCP ERP", "- giay"]) assert.ok(text.includes(term), term);
});

test("the bundled bien-ban skill can be discovered and read like every other bundled skill", t => {
  const { home } = fixture(t);
  const all = skillList();
  assert.deepEqual(all.omitted_reason, []);
  const example = (name: string) => readFileSync(join(import.meta.dirname, "../config", name + ".example.yaml"), "utf8");
  const config = join(home, "config");
  mkdirSync(config);
  for (const dir of ["TaiLieuMau", "DuAnThu"]) mkdirSync(join(home, dir));
  writeFileSync(join(config, "workspaces.yaml"), example("workspaces").replaceAll("C:\\ViDu", () => home.replaceAll("'", "''")));
  writeFileSync(join(config, "ban-do.yaml"), example("ban-do"));
  const setup = loadSetup(home);
  assert.deepEqual(setup.notes, []);
  const named = setup.workspaces.flatMap(({ map }) => {
    assert.ok(map);
    return [...map.skill, ...map.the.flatMap(card => card.skill ?? [])];
  });
  assert.deepEqual(new Set(named), new Set(all.skills.map(s => s.name)));
  const listed = skillList({ pack: "soan_thao" }).skills.find(s => s.name === "bien-ban");
  assert.match(listed!.description, /biên bản họp.*nghiệm thu/);
  const result = skillGet({ name: "bien-ban" });
  assert.equal(result.pack, "soan_thao");
  assert.ok(result.body.split("\n").length <= 150);
  for (const term of ["ghi chú", "mẫu cũ", "chưa xác nhận", "tiêu chí", "ket_qua", "work_update", "work_decide"])
    assert.ok(result.body.includes(term), term);
});
