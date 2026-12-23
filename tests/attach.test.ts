import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { after, test, type TestContext } from "node:test";
import { AioError } from "../src/core/errors.ts";
import { attachStatus, changeAttachment, describePlan, findClaude, MAIN, sensitive, type AttachEnv } from "../src/dashboard/attach.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "aio-attach-")));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const get = (path: string) => readFileSync(path, "utf8");

/** A temp folder, a temp home and a `claude` that only edits that home's .claude.json. */
function world(o: { fail?: boolean } = {}) {
  const base = join(root, String(++n));
  const folder = join(base, "DuAn");
  const userHome = join(base, "home");
  mkdirSync(folder, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  const calls: { args: string[]; cwd: string }[] = [];
  const config = join(userHome, ".claude.json");
  const env: AttachEnv = {
    userHome, backupDir: join(base, "backup"), now: () => Date.parse("2026-12-23T03:00:00Z"),
    claude: async (args, cwd) => {
      calls.push({ args, cwd });
      if (o.fail) return { code: 1, out: "boom" };
      const data = existsSync(config) ? JSON.parse(get(config)) : {};
      // Like the real command, records the folder under its real path.
      const servers = ((data.projects ??= {})[realpathSync.native(cwd).replaceAll("\\", "/")] ??= {}).mcpServers ??= {};
      if (args[1] === "add") servers.aio = { command: "node", args: args.slice(args.indexOf("--") + 2) };
      else delete servers.aio;
      writeFileSync(config, JSON.stringify(data));
      return { code: 0, out: "ok" };
    },
  };
  return { base, folder, env, calls, config };
}
const rejects = (p: Promise<unknown>, pattern: RegExp) => assert.rejects(p, (e) => e instanceof AioError && pattern.test(e.message));

test("codex: an empty folder gets both files and loses them again", async () => {
  const { folder, env } = world();
  assert.deepEqual(attachStatus(env, folder).codex, { mcp: "khong", hooks: "khong" });
  await changeAttachment(env, folder, "codex", "gan");
  const toml = get(join(folder, ".codex", "config.toml"));
  assert.match(toml, /^\[mcp_servers\.aio\]\ncommand = "node"\n/);
  assert.ok(toml.includes(JSON.stringify(MAIN)));
  const hooks = JSON.parse(get(join(folder, ".codex", "hooks.json"))).hooks;
  assert.deepEqual(Object.keys(hooks), ["SessionStart", "UserPromptSubmit", "Stop"]);
  assert.match(hooks.Stop[0].hooks[0].command, /hook --client codex-cli --event Stop$/);
  assert.deepEqual(attachStatus(env, folder).codex, { mcp: "co", hooks: "du" });
  assert.deepEqual(describePlan(env, folder, "codex", "gan"), ["Không có gì cần đổi."]);

  await changeAttachment(env, folder, "codex", "go");
  assert.equal(existsSync(join(folder, ".codex", "config.toml")), false);
  assert.equal(existsSync(join(folder, ".codex", "hooks.json")), false);
  assert.deepEqual(attachStatus(env, folder).codex, { mcp: "khong", hooks: "khong" });
});

test("codex: the user's own settings survive attach and detach, and a copy is kept", async () => {
  const { folder, env } = world();
  const toml = `# của tôi\nmodel = "x"\n\n[mcp_servers.khac]\ncommand = "npx"\nargs = ["a"]\n\n# nhóm khác\n[profiles.nhanh]\nmodel = "y"\n`;
  const hooks = { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] }, khac: 1 };
  put(join(folder, ".codex", "config.toml"), toml);
  put(join(folder, ".codex", "hooks.json"), JSON.stringify(hooks));

  await changeAttachment(env, folder, "codex", "gan");
  assert.ok(get(join(folder, ".codex", "config.toml")).startsWith(toml));
  assert.equal(JSON.parse(get(join(folder, ".codex", "hooks.json"))).hooks.Stop.length, 2);
  const [stamp] = readdirSync(env.backupDir);
  assert.equal(get(join(env.backupDir, stamp!, "DuAn", ".codex", "config.toml")), toml, "copy of what was there before");

  await changeAttachment(env, folder, "codex", "go");
  assert.equal(get(join(folder, ".codex", "config.toml")), toml);
  assert.deepEqual(JSON.parse(get(join(folder, ".codex", "hooks.json"))), hooks);
});

test("codex: our table in the middle is removed without touching its neighbours", async () => {
  const { folder, env } = world();
  const config = join(folder, ".codex", "config.toml");
  put(config, `a = 1\n\n[mcp_servers.aio]\ncommand = "node"\nargs = [${JSON.stringify(MAIN)}, "stdio"]\n\n# về sau\n[b]\nc = 2\n`);
  await changeAttachment(env, folder, "codex", "go");
  assert.equal(get(config), "a = 1\n\n# về sau\n[b]\nc = 2\n");
});

test("a file that is not fully understood is left alone, and so is everything else", async () => {
  const odd = [
    'x = """\n[mcp_servers.aio]\n"""\n',
    'mcp_servers = { aio = { command = "z" } }\n',
    "[mcp_servers]\naio = { command = \"z\" }\n",
    'mcp_servers.aio.command = "z"\n',
    '[mcp_servers.aio]\ncommand = "node"\n[mcp_servers.aio.env]\nK = "v"\n',
    `[mcp_servers.aio]\nargs = [\n  ${JSON.stringify(MAIN)},\n]\n`,
  ];
  for (const text of odd) {
    const { folder, env } = world();
    put(join(folder, ".codex", "config.toml"), text);
    assert.equal(attachStatus(env, folder).codex.mcp, "khong_ro", text);
    for (const action of ["gan", "go"] as const) await rejects(changeAttachment(env, folder, "codex", action), /Không hiểu hết/);
    assert.equal(get(join(folder, ".codex", "config.toml")), text);
    assert.equal(existsSync(join(folder, ".codex", "hooks.json")), false);
  }
  for (const text of ["{ // comment\n}", "[]", '{"hooks": []}', '{"hooks": {"Stop": "x"}}']) {
    const { folder, env, calls } = world();
    put(join(folder, ".claude", "settings.local.json"), text);
    assert.equal(attachStatus(env, folder).claude.hooks, "khong_ro", text);
    await rejects(changeAttachment(env, folder, "claude", "gan"), /Không hiểu hết/);
    assert.equal(get(join(folder, ".claude", "settings.local.json")), text);
    assert.equal(calls.length, 0, "claude is not run when a file cannot be read");
  }
});

test("codex: another server called aio is not ours to change", async () => {
  const { folder, env } = world();
  const text = '[mcp_servers.aio]\ncommand = "other"\nargs = ["x"]\n';
  put(join(folder, ".codex", "config.toml"), text);
  assert.equal(attachStatus(env, folder).codex.mcp, "khac");
  await rejects(changeAttachment(env, folder, "codex", "gan"), /không phải của AIO/);
  await rejects(changeAttachment(env, folder, "codex", "go"), /không phải của AIO/);
  assert.equal(get(join(folder, ".codex", "config.toml")), text);
});

test("claude: uses the claude command for the server and merges the hooks", async () => {
  const { folder, env, calls } = world();
  const settings = join(folder, ".claude", "settings.local.json");
  const mine = { permissions: { allow: ["Bash(ls)"] }, hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "echo" }] }] } };
  put(settings, JSON.stringify(mine));
  put(join(folder, ".git", "info", "exclude"), "*.log\n");

  const plan = describePlan(env, folder, "claude", "gan");
  assert.match(plan.join("\n"), /claude mcp add/);
  assert.equal(calls.length, 0, "planning changes nothing");
  await changeAttachment(env, folder, "claude", "gan");
  assert.deepEqual(calls[0]!.args, ["mcp", "add", "--scope", "local", "--transport", "stdio", "aio", "--", "node", MAIN, "stdio", "--client", "claude-code"]);
  assert.equal(calls[0]!.cwd, folder);
  const after = JSON.parse(get(settings));
  assert.deepEqual(after.permissions, mine.permissions);
  assert.deepEqual(after.hooks.PreToolUse, mine.hooks.PreToolUse);
  assert.match(after.hooks.SessionStart[0].hooks[0].command, /--client claude-code/);
  assert.equal(get(join(folder, ".git", "info", "exclude")), "*.log\n\n# AIO (local only)\n/.claude/settings.local.json\n");
  assert.deepEqual(attachStatus(env, folder).claude, { mcp: "co", hooks: "du" });

  await changeAttachment(env, folder, "codex", "gan");
  assert.match(get(join(folder, ".git", "info", "exclude")), /# AIO \(local only\)\n\/\.codex\/\n\/\.claude\/settings\.local\.json\n/);
  await changeAttachment(env, folder, "codex", "go");

  await changeAttachment(env, folder, "claude", "go");
  assert.deepEqual(calls.at(-1)!.args, ["mcp", "remove", "aio", "--scope", "local"]);
  assert.deepEqual(JSON.parse(get(settings)), mine);
  assert.equal(get(join(folder, ".git", "info", "exclude")), "*.log\n");
  assert.deepEqual(attachStatus(env, folder).claude, { mcp: "khong", hooks: "khong" });
});

test("claude: when the command fails nothing is written", async () => {
  const { folder, env } = world({ fail: true });
  await rejects(changeAttachment(env, folder, "claude", "gan"), /boom/);
  assert.equal(existsSync(join(folder, ".claude")), false);
  await rejects(changeAttachment({ ...env, claude: null }, folder, "claude", "gan"), /không tìm thấy lệnh claude/);
});

test("claude: reads its own entry under either path spelling and the repository root", async () => {
  const { folder, env, config, calls } = world();
  const inner = join(folder, "goi", "con");
  mkdirSync(join(folder, ".git"), { recursive: true });
  mkdirSync(inner, { recursive: true });
  writeFileSync(config, JSON.stringify({ secret: "x", projects: { [folder.toUpperCase()]: { mcpServers: { aio: { command: "node", args: [MAIN.replaceAll("/", "\\")] } } } } }));
  assert.equal(attachStatus(env, folder).claude.mcp, "co");
  assert.equal(attachStatus(env, inner).claude.mcp, "co", "a folder inside the repository shares its entry");

  writeFileSync(config, JSON.stringify({ projects: { [folder]: { mcpServers: { aio: { command: "khác", args: [] } } } } }));
  assert.equal(attachStatus(env, folder).claude.mcp, "khac");
  await rejects(changeAttachment(env, folder, "claude", "gan"), /máy chủ "aio" khác/);
  await changeAttachment(env, folder, "claude", "go");
  assert.equal(calls.length, 0, "another server is never removed");

  writeFileSync(config, "{broken");
  assert.equal(attachStatus(env, folder).claude.mcp, "khong_ro");
  await rejects(changeAttachment(env, folder, "claude", "gan"), /~\/\.claude\.json/);
});

test("a missing folder is reported, not created", async () => {
  const { base, env } = world();
  const gone = join(base, "khong-co");
  assert.equal(attachStatus(env, gone).exists, false);
  await rejects(changeAttachment(env, gone, "codex", "gan"), /Không thấy thư mục/);
  assert.equal(existsSync(gone), false);
});

test("ERP-looking and khach_hang folders are sensitive", () => {
  for (const p of ["C:\\Demo\\demo-mcp_projectos-fake", "D:\\khach\\demo-bravo-fake", "D:\\x\\demo-gwr-fake\\a"]) assert.ok(sensitive([p], false).length, p);
  assert.ok(sensitive(["C:\\du-an"], true).length);
  assert.deepEqual(sensitive(["C:\\du-an\\MucMay"], false), []);
});

test("the real claude command is found on PATH only and gets its arguments intact", { skip: process.platform !== "win32" }, async () => {
  const base = join(root, "path test");
  const bin = join(base, "bin dir");
  const cwd = join(base, "work");
  const out = join(base, "args.txt");
  put(join(bin, "claude.cmd"), `@echo off\r\necho %*> "${out}"\r\n`);
  put(join(cwd, "claude.cmd"), `@echo off\r\necho planted> "${out}"\r\n`);
  const run = findClaude(`.;${bin}`)!;
  const result = await run(["mcp", "add", "--", "node", "C:/a b/main.ts"], cwd);
  assert.equal(result.code, 0, result.out);
  assert.equal(get(out).trim(), '"mcp" "add" "--" "node" "C:/a b/main.ts"');
  assert.equal(findClaude(cwd.replace("work", "nothing")), null);
  assert.equal(findClaude("."), null, "a relative PATH entry is ignored");
});

// ---------------------------------------------------------------- R6 findings

/** A link to a folder; a junction needs no special right on Windows. */
const link = (target: string, at: string) => symlinkSync(target, at, "junction");

/** Makes a temp folder the user folder, so that refusing it can be tried without touching the real one. */
function asHome(t: TestContext, dir: string) {
  const old = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = process.env.HOME = dir;
  t.after(() => Object.assign(process.env, old));
  assert.equal(homedir(), dir, "the stand-in is in place before anything is tried");
}

test("the user folder, its parents, drive roots and secret folders are never written to", async (t) => {
  const { base, env, calls } = world();
  const home = join(base, "nha", "toi");
  const secret = join(base, ".ssh", "x");
  for (const d of [home, secret]) mkdirSync(d, { recursive: true });
  asHome(t, home);
  for (const folder of [home, dirname(home), secret]) {
    for (const action of ["gan", "go"] as const) {
      for (const app of ["codex", "claude"] as const) await rejects(changeAttachment(env, folder, app, action), /Không gắn hay gỡ/);
    }
    assert.equal(existsSync(join(folder, ".codex")), false);
    assert.equal(existsSync(join(folder, ".claude")), false);
    assert.ok(attachStatus(env, folder).refuse.gan && attachStatus(env, folder).refuse.go);
  }
  // Planning only reads, so the real drive root is safe to name here.
  assert.throws(() => describePlan(env, parse(base).root, "codex", "gan"), /gốc ổ đĩa/);
  assert.equal(calls.length, 0);
});

test("a folder of the running ERP system is never attached to, even through a link, but can be detached", async () => {
  const { base, env } = world();
  const erp = join(base, "demo-mcp_projectos-fake", "con");
  mkdirSync(erp, { recursive: true });
  link(join(base, "demo-mcp_projectos-fake"), join(base, "vo-hai"));
  for (const folder of [erp, join(base, "vo-hai", "con"), join(base, "vo-hai")]) {
    for (const app of ["codex", "claude"] as const) await rejects(changeAttachment(env, folder, app, "gan"), /đang chạy chính thức/);
    assert.ok(attachStatus(env, folder).refuse.gan);
    assert.equal(attachStatus(env, folder).refuse.go, null);
    assert.equal(existsSync(join(folder, ".codex")), false);
  }
  put(join(erp, ".codex", "config.toml"), `[mcp_servers.aio]\ncommand = "node"\nargs = [${JSON.stringify(MAIN)}]\n`);
  await changeAttachment(env, erp, "codex", "go");
  assert.equal(existsSync(join(erp, ".codex", "config.toml")), false);
});

test("a folder reached through a link is handled under its real path", async () => {
  const { base, folder, env, calls, config } = world();
  const through = join(base, "duong-tat");
  link(folder, through);
  await changeAttachment(env, through, "claude", "gan");
  assert.equal(calls[0]!.cwd.toLowerCase(), realpathSync.native(folder).toLowerCase());
  assert.equal(attachStatus(env, through).claude.mcp, "co");
  assert.equal(attachStatus(env, folder).claude.mcp, "co");
  // Claude may also have recorded the link's own spelling.
  writeFileSync(config, JSON.stringify({ projects: { [through]: { mcpServers: { aio: { command: "node", args: [MAIN] } } } } }));
  assert.equal(attachStatus(env, folder).claude.mcp, "co");
  // The command finds an entry only under the spelling it was recorded with.
  await changeAttachment(env, through, "claude", "go");
  assert.equal(calls.at(-1)!.cwd, through);
});

test("settings that are links are not edited, and what they point at stays", async () => {
  for (const [rel, app] of [[[".codex"], "codex"], [[".claude"], "claude"], [[".git", "info"], "codex"]] as const) {
    const { base, folder, env, calls } = world();
    const outside = join(base, "ngoai");
    mkdirSync(outside);
    mkdirSync(join(folder, ...rel.slice(0, -1)), { recursive: true });
    link(outside, join(folder, ...rel));
    for (const action of ["gan", "go"] as const) await rejects(changeAttachment(env, folder, app, action), /là liên kết/);
    assert.deepEqual(readdirSync(outside), [], rel.join("/"));
    assert.equal(calls.length, 0);
    assert.ok(attachStatus(env, folder).problems.some((p) => /là liên kết/.test(p)), rel.join("/"));
  }
});

test("a settings file that is a link is not replaced", async (t) => {
  const { base, folder, env } = world();
  const real = join(base, "that.toml");
  writeFileSync(real, "a = 1\n");
  mkdirSync(join(folder, ".codex"));
  try {
    symlinkSync(real, join(folder, ".codex", "config.toml"), "file");
  } catch {
    return t.skip("this account may not create file links");
  }
  await rejects(changeAttachment(env, folder, "codex", "gan"), /là liên kết/);
  assert.equal(get(real), "a = 1\n");
});

test("detaching in a sub-folder leaves the server entry of the repository above it", async () => {
  const { folder, env, calls } = world();
  const inner = join(folder, "docs");
  mkdirSync(join(folder, ".git"), { recursive: true });
  mkdirSync(inner);
  writeFileSync(join(env.userHome, ".claude.json"), JSON.stringify({ projects: { [folder]: { mcpServers: { aio: { command: "node", args: [MAIN] } } } } }));
  assert.deepEqual(attachStatus(env, inner).claude, { mcp: "co", hooks: "khong", qua: realpathSync.native(folder) });
  assert.equal("qua" in attachStatus(env, folder).claude, false);
  await changeAttachment(env, inner, "claude", "gan");
  const plan = describePlan(env, inner, "claude", "go").join("\n");
  assert.doesNotMatch(plan, /claude mcp remove/);
  assert.match(plan, /giữ nguyên/);
  await changeAttachment(env, inner, "claude", "go");
  assert.equal(calls.length, 0, "the repository's entry is not ours to remove from here");
  assert.equal(attachStatus(env, folder).claude.mcp, "co");
});
