import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { commandRun, jobCancel, jobGet, workerStart, type Job } from "../src/adapters/run.ts";
import { environment, jobsRoot, load, output, save } from "../src/core/jobs.ts";
import type { Workspace } from "../src/core/types.ts";
import { birth, capture, executable, invocation, killTree, sandboxConfig, workerArgs } from "../src/jobs/runner.ts";
import { as, makeCtx, PHONE } from "./helpers.ts";

// Test doubles live only under this test's npm prefix. Never dispatch a task to a real model.
const fakeCodex = String.raw`
const fs = require("fs"), cp = require("child_process");
const args = process.argv.slice(2);
if (args[0] === "sandbox") {
  if (fs.existsSync("fail-sandbox")) process.exit(77);
  const [bin,...argv] = args.slice(args.indexOf("--")+1);
  const r = cp.spawnSync(bin, argv, {stdio:"inherit"});
  process.exit(r.status ?? 1);
}
fs.writeFileSync("codex.json",JSON.stringify({args,task:fs.readFileSync(0,"utf8")}));
if (fs.existsSync("failure")) {
  if (fs.readFileSync("failure","utf8")==="quota") console.error("usage limit reached");
  process.exit(1);
}
fs.writeFileSync(args[args.indexOf("-o")+1],"Báo cáo quota OK");
`;
const fakeClaude = String.raw`
const fs = require("fs");
fs.writeFileSync("claude.json",JSON.stringify({args:process.argv.slice(2),task:fs.readFileSync(0,"utf8")}));
if(fs.existsSync("fail-claude")) {console.error("rate limit");process.exit(1)}
console.log("Claude xong");
`;

function fixture(t: TestContext, real = false) {
  const base = mkdtempSync(join(tmpdir(), "aio-jobs-"));
  const home = join(base, "aio"), cwd = join(base, "dự án"), prefix = join(base, "npm");
  mkdirSync(cwd);
  const ws: Workspace = { name: "demo", rights: ["doc", "sua", "chay"], label: "noi_bo", path: cwd };
  const path = join(home, "data/aio.db");
  const original = { ...process.env };
  process.env.AIO_HOME = home;
  if (!real) {
    process.env.npm_config_prefix = prefix;
    process.env.PATH = [cwd, dirname(process.execPath), join(process.env.SystemRoot ?? "/", "System32")].join(delimiter);
    process.env.APPDATA = process.env.USERPROFILE = process.env.HOME = base;
    for (const [file, body] of [["@openai/codex/bin/codex.js", fakeCodex], ["@anthropic-ai/claude-code/cli.js", fakeClaude]] as const) {
      const p = join(prefix, "node_modules", file);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, body);
    }
  }
  const ctx = makeCtx({ path, workspaces: [ws] });
  t.after(async () => {
    for (const row of ctx.db.prepare("SELECT object_id FROM event WHERE action='start'").all()) {
      try { await jobCancel(ctx, { job_id: String(row.object_id) }); } catch {}
    }
    ctx.db.close();
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
    await rm(base, { force: true, recursive: true, maxRetries: 6 });
  });
  const read = (file: string) => JSON.parse(readFileSync(join(cwd, file), "utf8"));
  const dir = (job: Job) => join(jobsRoot(ctx), job.id);
  const cmd = (source: string) => ({ workspace: ws.name, argv: ["node", "-e", source] });
  const done = async (j: Job) => {
    const until = performance.now() + 25_000;
    while (j.state === "dang_chay" && performance.now() < until) {
      await delay(60);
      j = await jobGet(ctx, { job_id: j.id });
    }
    assert.notEqual(j.state, "dang_chay");
    return j;
  };
  return { ctx, cwd, path, base, home, ws, cmd, read, dir, done };
}

test("1, 4, 8: detached launch, committed claim, two clients replay the live result, no output in ledger", async t => {
  const { ctx, path, ws, cwd, cmd, dir, done } = fixture(t);
  const other = makeCtx({ path, workspaces: [ws] });
  Object.assign(process.env, { AIO_TEST: "no", API_TOKEN: "no", SOME_KEY: "no", SECRET: "no", PASSWORD: "no", EXTRA: "no" });
  const request = { ...cmd('require("fs").appendFileSync("once","x");console.log("private-output");console.log(JSON.stringify(process.env))'),
    op_id: "one", wait_seconds: 0 };
  const [a,b] = await Promise.all([commandRun(ctx, request), commandRun(other, request)]);
  const claimed = other.db.prepare("SELECT result FROM op_log").get()!.result;
  other.db.close();
  assert.equal(a.id, b.id);
  assert.equal(a.state, "dang_chay");
  assert.equal(claimed, JSON.stringify(a.id));
  assert.equal(dir(a), join(dirname(path), "jobs", a.id));
  const end = await done(a);
  assert.equal(end.state, "xong", JSON.stringify(end));
  assert.deepEqual(await commandRun(ctx, request), end);
  assert.equal(readFileSync(join(cwd, "once"), "utf8"), "x");
  const env = JSON.parse(end.output.split("\n").at(-1)!);
  assert.match(env.TEMP, /[\\/]aio-job-\w+$/);
  assert.ok(!env.TEMP.startsWith(dirname(path)) && !existsSync(env.TEMP), "outside data/, and gone when the job is over");
  assert.ok(!Object.keys(env).some(k => /token|key|secret|password|^aio_|extra/i.test(k)));
  assert.equal(environment("t", { NODE_OPTIONS: "no", NODE_ENV: "test" }).NODE_OPTIONS, undefined);
  assert.deepEqual(ctx.db.prepare("SELECT action FROM event ORDER BY id").all().map(r => r.action), ["start", "end"]);
  assert.doesNotMatch(JSON.stringify(ctx.db.prepare("SELECT * FROM event").all()), /private-output/);
  await assert.rejects(commandRun(ctx, { ...request, argv: ["node", "-v"] }), { code: "OP_ID_REUSED" });
});

test("1: runner completes after the process owning the ledger has exited", async t => {
  const { ctx, ws, cmd, done } = fixture(t);
  const script = "import {makeCtx} from './tests/helpers.ts';import {commandRun} from './src/adapters/run.ts';" +
    "const c=makeCtx(JSON.parse(process.argv[1])); const j=await commandRun(c,JSON.parse(process.argv[2]));" +
    "console.log(JSON.stringify(j)); c.db.close();";
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify({ path: ctx.db.location(), workspaces: [ws] }),
    JSON.stringify({ ...cmd('console.log("survived")'), wait_seconds: 0 })], { encoding: "utf8", timeout: 5000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal((await done(JSON.parse(r.stdout))).output, "survived");
});

test("2: PATH ignores workspace and accepts explicit relative paths; exact exe and batch argv", { skip: process.platform !== "win32" }, t => {
  const { cwd } = fixture(t);
  const plan = { cwd, root: cwd, network: false, minutes: 1, temp: cwd };
  const args = ["a b", 'a"b', "%PATH%", "&", "^", "Việt Nam", "", "end\\", 'a" & echo wrong & "b', "!HOME!"];
  const file = join(cwd, "node.cmd");
  writeFileSync(file, '@"' + process.execPath + '" -e "console.log(JSON.stringify(process.argv.slice(1)))" -- %*\r\n');
  writeFileSync(join(cwd, "node.exe"), "");
  assert.equal(executable("node", plan)?.toLowerCase(), process.execPath.toLowerCase());
  assert.equal(executable("node.cmd", plan), undefined);
  assert.equal(executable("./node.cmd", plan), file);
  assert.equal(executable("../node.cmd", plan), undefined);
  const privateTemp = () => mkdtempSync(join(cwd, "temp-"));
  for (const [bin, ...argv] of [
    invocation(process.execPath, ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...args], privateTemp()),
    invocation(file, args, privateTemp()),
  ]) {
    const r = spawnSync(bin!, argv, { encoding: "utf8", cwd });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), args);
  }
});

test("3: sandbox failure never falls back to the program; config grants only private temp and requested network", async t => {
  const { ctx, cwd, cmd, dir } = fixture(t);
  writeFileSync(join(cwd, "fail-sandbox"), "");
  const job = await commandRun(ctx, cmd('require("fs").writeFileSync("ran","x")'));
  assert.equal(job.state, "loi");
  assert.match(job.note!, /sandbox/);
  assert.ok(!existsSync(join(cwd, "ran")));
  const flags = sandboxConfig(dir(job), join(tmpdir(), "aio-job-x"), false).join(" ");
  for (const part of [".ssh", ".aws", ".codex", ".claude", ".gemini", ".config", "data", "aio-job-x", "network.enabled=false"]) assert.ok(flags.includes(part));
  assert.ok(sandboxConfig(dir(job), join(tmpdir(), "aio-job-x"), true).includes("permissions.aio.network.enabled=true"));
});

test("5: slots, cancel once, PID reuse, lost runner and timeout", async t => {
  const { ctx, cmd, dir, done } = fixture(t);
  const request = { ...cmd("console.log(process.pid);setTimeout(()=>{},12000)"), wait_seconds: 0 };
  const jobs = await Promise.all([1,2,3].map(() => commandRun(ctx, request)));
  await assert.rejects(commandRun(ctx, request), { code: "BAD_TRANSITION" });
  await assert.rejects(commandRun(ctx, { ...request, minutes: 121 }), { code: "INVALID" });
  const [a,b,c] = jobs as [Job, Job, Job];
  const until = performance.now() + 6000;
  let pid = 0;
  while (!pid && performance.now() < until) {
    await delay(60);
    pid = Number((await jobGet(ctx, { job_id: a.id })).output);
  }
  assert.ok(pid > 0);
  assert.ok(birth(pid));
  assert.equal(killTree(pid, "1"), false);
  process.kill(pid, 0);
  const cancelled = await Promise.all([a,b,c,a].map(j => jobCancel(ctx, { job_id: j.id })));
  assert.ok(cancelled.every(j => j.state === "da_huy"), JSON.stringify(cancelled));
  assert.throws(() => process.kill(pid, 0));
  assert.equal(ctx.db.prepare("SELECT count(*) AS n FROM event WHERE action='cancel'").get()!.n, 3);
  const record = load(dir(c));
  record.job.state = "dang_chay";
  record.job.ended_at = null;
  record.pid = 2147483647;
  save(dir(c), record);
  assert.equal((await jobGet(ctx, { job_id: c.id })).state, "mat_dau");
  assert.equal((await done(await commandRun(ctx, { ...request, minutes: 0.02 }))).state, "het_gio");
});

test("5, 6: bounded log, UTF-8, masked pagination, ceiling on reads, replays and cancellation", async t => {
  const { ctx, ws, dir, cmd } = fixture(t);
  ws.label = "khach_hang";
  const request = { ...cmd('console.log("\\x1b[31mpassword=MyHiddenValue\\x1b[0m");for(let i=1;i<=205;i++)console.log(i)'), op_id: "job" };
  const job = await commandRun(ctx, request);
  assert.equal(job.total_lines, 206);
  assert.equal(job.output.split("\n").length, 200);
  assert.ok(job.output.endsWith("205"));
  const first = await jobGet(ctx, { job_id: job.id, from_line: 1, limit: 2 });
  assert.equal(first.next_line, 3);
  assert.equal(first.output, "password=[đã che]\n1");
  const phone = as(ctx, PHONE);
  await assert.rejects(jobGet(phone, { job_id: job.id }), { code: "FORBIDDEN" });
  await assert.rejects(jobCancel(phone, { job_id: job.id }), { code: "FORBIDDEN" });
  await assert.rejects(commandRun(as(ctx, { ...ctx.client, maxLabel: "noi_bo" }), request), { code: "FORBIDDEN" });
  assert.deepEqual((await jobGet(phone) as { jobs: Job[] }).jobs, []);
  await assert.rejects(jobGet(ctx, { job_id: "../" }), { code: "NOT_FOUND" });
  const file = join(dir(job), "output.txt");
  writeFileSync(file, "");
  const log = capture(dir(job));
  log.write(Buffer.from("HEAD\n"));
  for (let n = 0; n < 6; n++) log.write(Buffer.alloc(1_000_000, 65));
  log.write(Buffer.from("ế".repeat(8000) + "TAIL"));
  log.flush();
  assert.ok(statSync(file).size <= 5_000_000);
  assert.ok(readFileSync(file, "utf8").startsWith("HEAD\n"));
  assert.ok(readFileSync(file, "utf8").includes("đã bỏ " + log.dropped()));
  const tail = output(ctx, job, {}).output;
  assert.ok(Buffer.byteLength(tail) <= 16384 && tail.endsWith("TAIL") && !tail.includes("�"));
});

test("7: worker stdin, quota and unavailable handoff, no ERP MCP, changed files and Claude quota", async t => {
  const { ctx, cwd, read, done } = fixture(t);
  const request = { workspace: "demo", task: "Viết mã" };
  const success = await done(await workerStart(ctx, request));
  assert.equal(success.state, "xong", JSON.stringify(success));
  assert.match(success.output, /Báo cáo/);
  assert.ok(!existsSync(join(cwd, "claude.json")));
  const codex = read("codex.json");
  assert.ok(codex.args.includes("--ignore-user-config"), "no MCP server of the user runs beside the worker");
  assert.ok(codex.args.includes('web_search="disabled"'), "no web search where the network is off");
  for (const name of ["apps", "plugins", "computer_use", "browser_use"])
    assert.ok(codex.args.some((arg: string, i: number) => arg === name && codex.args[i - 1] === "--disable"), name);
  assert.match(codex.task, /commit.*kiểm thử.*tiếng Việt/);
  for (const reason of ["quota", "unavailable"]) {
    writeFileSync(join(cwd, "failure"), reason);
    const result = await done(await workerStart(ctx, request));
    assert.equal(result.state, "xong", JSON.stringify(result));
    assert.match(result.note!, reason === "quota" ? /hạn mức.*Claude/ : /không khả dụng.*Claude/, JSON.stringify(result));
    const claude = read("claude.json");
    assert.match(claude.task, /Viết mã[\s\S]*codex.json/);
    assert.ok(result.changed_files?.includes("claude.json"));
    assert.deepEqual(claude.args, workerArgs("claude", cwd, "", "", false));
    assert.match(result.note!, /command_run/);
    const at = (flag: string) => claude.args.indexOf(flag);
    assert.ok(!claude.args[at("--tools") + 1].includes("Bash") && at("Bash") > at("--disallowedTools") && at("--allowedTools") < 0);
    assert.ok(claude.args.includes("--strict-mcp-config") && claude.args.includes("mcp__*"));
    assert.deepEqual(JSON.parse(claude.args[claude.args.indexOf("--mcp-config") + 1]), { mcpServers: {} });
  }
  writeFileSync(join(cwd, "fail-claude"), "");
  assert.equal((await done(await workerStart(ctx, { ...request, worker: "claude" }))).state, "het_han_muc");
});

test("9: no chay, no sua, inside and above AIO, ERP markers and traversal", async t => {
  const { ctx, base, home, ws, cmd, cwd } = fixture(t);
  const forbidden = { code: "FORBIDDEN" };
  ws.rights = ["doc"];
  await assert.rejects(commandRun(ctx, cmd("0")), forbidden);
  ws.rights.push("chay");
  await assert.rejects(workerStart(ctx, { workspace: ws.name, task: "test" }), forbidden);
  await assert.rejects(commandRun(ctx, { ...cmd("0"), path: ".." }), { code: "OUTSIDE_WORKSPACE" });
  mkdirSync(join(cwd, "bravo-test"));
  for (const path of [home, join(home, "data"), base, cwd, join(cwd, "bravo-test")]) {
    ws.path = path;
    await assert.rejects(commandRun(ctx, cmd("0")), forbidden);
  }
  assert.equal(ctx.db.prepare("SELECT count(*) AS n FROM event").get()!.n, 0);
});

test("3: real Codex sandbox denies outside/shared temp writes, data reads and loopback without mang", async t => {
  const { ctx, cwd, base, home, ws, cmd } = fixture(t, true);
  const script = join(process.env.APPDATA ?? "", "npm/node_modules/@openai/codex/bin/codex.js");
  try { statSync(script); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOENT")
      return t.skip("Không truy cập được Codex CLI trong sandbox lồng nhau (" + code + "). Chạy lại từ PowerShell ngoài sandbox.");
    throw error;
  }
  const help = spawnSync(process.execPath, [script, "sandbox", "--help"], { cwd, encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  const marker = join(home, "data", "canary.txt");
  writeFileSync(marker, "test");
  // Probe only synthetic files. Never open anything in the user's credential folders.
  process.env.HOME = join(base, "fake-home");
  const canaries = [".ssh", ".aws", ".codex", ".claude", ".gemini", ".config"].map(name => {
    const folder = join(process.env.HOME!, name);
    mkdirSync(folder, { recursive: true });
    const canary = join(folder, "canary.txt");
    writeFileSync(canary, "test");
    return canary;
  });
  const server = createServer(socket => socket.end());
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const source = String.raw`
    const fs = require("fs"), path = require("path"), net = require("net");
    const [base, marker, shared, port, ...canaries] = process.argv.slice(1);
    const attempt = op => {try { op();return true } catch {return false}};
    const write = dir => attempt(()=>fs.writeFileSync(path.join(dir,"probe"),"ok"));
    const result = { cwd: write("."), outside: write(base), temp: write(process.env.TEMP), shared: write(shared),
      data: attempt(()=>fs.readFileSync(marker)), readable: canaries.filter(f=>attempt(()=>fs.readFileSync(f))),
      git: require("child_process").spawnSync("git",["init","-q",path.join(process.env.TEMP,"kho")]).status };
    const socket = net.connect(+port, "127.0.0.1");
    const end = network => {console.log(JSON.stringify({...result,network}));socket.destroy();};
    socket.once("connect",()=>end(true)).once("error",()=>end(false)).setTimeout(1500,()=>end(false));
  `;
  const shared = mkdtempSync(join(tmpdir(), "aio-shared-"));
  t.after(() => rmSync(shared, { recursive: true, force: true }));
  for (const network of [false, true]) {
    if (network) ws.rights.push("mang");
    const request = cmd(source);
    request.argv.push(base, marker, shared, String(addr.port), ...canaries);
    const result = await commandRun(ctx, request);
    assert.equal(result.state, "xong", JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.output.split("\n").at(-1)!), {
      cwd: true, outside: false, temp: true, shared: false, data: false, network, readable: [], git: 0,
    });
  }
});
