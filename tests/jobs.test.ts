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
import { quickChange } from "../src/assistant/change.ts";
import { fileChange, fileUndo } from "../src/adapters/write.ts";
import { documentCreate } from "../src/adapters/docgen.ts";
import { logEvent, newId, sha256 } from "../src/core/db.ts";
import { projectSave } from "../src/core/project.ts";
import { workClose, workGet, workOpen } from "../src/core/work.ts";
import { environment, jobsRoot, load, output, save, unchecked } from "../src/core/jobs.ts";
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
  const saved = readFileSync(join(dir(c), "job.json"), "utf8");
  assert.equal((await jobGet(ctx, { job_id: c.id })).state, "mat_dau");
  assert.equal(readFileSync(join(dir(c), "job.json"), "utf8"), saved);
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

test("full change history, compact card violations, progress lines and cleaned output", async t => {
  const { ctx, ws, cmd, dir } = fixture(t);
  const job = await commandRun(ctx, cmd("0"));
  const path = join(dir(job), "output.txt");
  const record = load(dir(job));
  ws.map = { skill: [], lenh: {}, doc_truoc: [], chi_nguoi_dung: [],
    the: [{ path: "cam", sua: "khong", vai_tro: "nguon", chua: "Nguồn" }] };
  record.job.changed_files = [...Array.from({ length: 1226 }, (_, i) => "src/" + i), "cam/cuoi"];
  save(dir(job), record);
  writeFileSync(path, "đầu\r\n" + "đang chờ\r".repeat(600) + "xong\r\ncuối");
  const detail = () => jobGet(ctx, { job_id: job.id });
  const got = await detail();
  assert.equal(got.output, "đầu\nxong\ncuối");
  assert.equal(got.total_lines, 3);
  writeFileSync(path, "10%\r20%\r100%\r");
  assert.equal((await detail()).output, "100%");
  assert.equal(got.changed_count, 1227);
  assert.equal(got.changed_files!.length, 30);
  assert.deepEqual(got.changed_folders, [{ folder: "src", count: 1226 }, { folder: "cam", count: 1 }]);
  assert.deepEqual(got.trai_the, ["cam/cuoi"]);
  assert.equal(load(dir(job)).job.changed_files!.length, 1227);
  ws.map.the[0]!.path = "src";
  assert.equal((await detail()).trai_the_count, 1226);
  assert.equal((await detail()).trai_the!.length, 30);
  rmSync(path);
  assert.equal((await detail()).output, "Kết quả đã được dọn");
  mkdirSync(path); // Reading this as a file would fail.
  const list = await jobGet(ctx);
  assert.ok("jobs" in list && !("output" in list.jobs[0]!));
  rmSync(path, { recursive: true });
});

test("damaged records release slots without overwriting files or claiming a stopped process", async t => {
  const { ctx, ws, cmd } = fixture(t);
  const ids = [newId("job"), newId("job"), newId("job")];
  for (const [i, id] of ids.entries()) {
    logEvent(ctx, "commandRun", id, "start", { workspace: ws.name, label: ws.label });
    const folder = join(jobsRoot(ctx), id);
    mkdirSync(folder, { recursive: true });
    if (i) writeFileSync(join(folder, "job.json"), i === 1 ? "{broken" : '{"job":{}}');
    if (i === 1) writeFileSync(join(folder, "output.txt"), "còn lại");
    if (i === 2) mkdirSync(join(folder, "output.txt"));
  }
  assert.equal((await commandRun(ctx, cmd("0"))).state, "xong");
  const list = await jobGet(ctx);
  assert.ok("jobs" in list && list.jobs.filter(j => j.state === "mat_dau").length === 3);
  for (const job_id of ids) {
    const j = await jobGet(ctx, { job_id });
    assert.equal(j.state, "mat_dau");
    assert.match(j.note!, /chưa biết tiến trình còn chạy hay không/);
    assert.equal(j.output, job_id === ids[1] ? "còn lại" : "");
    assert.equal(ctx.db.prepare("SELECT count(*) n FROM event WHERE object_id=? AND action='end'").get(job_id)?.n, 1);
    assert.ok(!existsSync(join(jobsRoot(ctx), job_id, "cancel")));
  }
  assert.equal(readFileSync(join(jobsRoot(ctx), ids[1]!, "job.json"), "utf8"), "{broken");
});

test("session linkage stays inside the original op, including file, document and job replays", async t => {
  const { ctx, cmd, ws, base, done } = fixture(t);
  const other = as(ctx, { ...ctx.client, sessionId: "s2" });
  const folder = join(base, "other");
  mkdirSync(folder);
  ctx.workspaces.push({ ...ws, path: folder, name: "other" });
  const work_id = workOpen(ctx, { title: "Một", goal: "Thử", workspace: ws.name }).work.id;
  const second = workOpen(other, { title: "Hai", goal: "Thử", workspace: "other" }).work.id;
  const changes = (path: string, workspace = ws.name) => [{ workspace, path, action: "tao" as const, text: "OK" }];
  assert.equal(fileChange(other, { changes: changes("hai", "other") }).work_id, second);
  assert.equal(fileChange(ctx, { changes: changes("khac", "other") }).work_id, null);
  assert.equal(fileChange(as(ctx, PHONE), { changes: changes("no-session") }).work_id, null);
  const file = { changes: changes("mot"), op_id: "file" };
  const doc = { workspace: ws.name, path: "in.docx", op_id: "doc", content: { kind: "word" as const, markdown: "Bản in" } };
  const run = { ...cmd("0"), op_id: "cmd" };
  const worker = { workspace: ws.name, task: "Kiểm", op_id: "worker" };
  const original = fileChange(ctx, file);
  const printed = documentCreate(ctx, doc);
  const ran = await commandRun(ctx, run);
  const sent = await done(await workerStart(ctx, worker));
  for (const r of [original, printed, ran, sent]) assert.equal(r.work_id, work_id);
  workOpen(ctx, { work_id: second, workspace: ws.name });
  assert.equal(fileChange(ctx, { changes: changes("mo-ho") }).work_id, null);
  workClose(ctx, { work_id, outcome: "huy", summary: "Dừng", expected_revision: 1 });
  assert.equal(fileChange(ctx, { changes: changes("tiep") }).work_id, second);
  assert.deepEqual(fileChange(ctx, file), original);
  assert.deepEqual(documentCreate(ctx, doc), printed);
  assert.equal((await commandRun(ctx, run)).work_id, work_id);
  assert.equal((await workerStart(ctx, worker)).work_id, work_id);
});

function checkFixture(t: TestContext) {
  const { ctx, ws, dir } = fixture(t);
  const work_id = workOpen(ctx, { title: "Thử", goal: "Kiểm" }).work.id;
  ws.map = { skill: [], lenh: { thu: "node -v" }, doc_truoc: [], chi_nguoi_dung: [],
    the: [{ path: "src", sua: "thang", vai_tro: "ma_nguon", chua: "Mã", xong_chay: ["thu"] }] };
  function run(path: string, name: string | null, changed_files: string[] = [], state: Job["state"] = "xong") {
    const id = newId("job"), at = new Date(++ctx.clock.t).toISOString();
    const job: Job = { id, work_id, path, workspace: ws.name, label: ws.label, kind: "lenh", title: "Thử",
      state, changed_files, started_at: at, ended_at: state === "dang_chay" ? null : at,
      exit_code: 0, output: "", total_lines: 0, note: null };
    logEvent(ctx, "commandRun", id, "start", { workspace: ws.name, label: ws.label, work_id, path, name });
    mkdirSync(dir(job), { recursive: true });
    save(dir(job), { job, pid: null });
    if (state === "dang_chay") writeFileSync(join(dir(job), "live"), "");
    return job;
  }
  const edit = (path: string) => logEvent(ctx, "file_change", work_id, "ghi", { files: [{ workspace: ws.name, path }] });
  return { ctx, ws, dir, work_id, run, edit, left: () => unchecked(ctx, work_id) };
}

test("W21 1: repeated CR before LF preserves lines and bare CR replaces progress", t => {
  const { ctx, dir, run } = checkFixture(t);
  const job = run(".", null);
  writeFileSync(join(dir(job), "output.txt"), "abc\r\r\nxyz\r\r\n10%\r20%\r100%");
  assert.equal(output(ctx, job, {}).output, "abc\nxyz\n100%");
});

test("W21 2: argv changes invalidate a pass, named commands do not", t => {
  const { run, edit, left } = checkFixture(t);
  edit("src/a");
  run("src", "thu", ["a"]);
  assert.deepEqual(left(), []);
  run("src", null, ["a"]);
  assert.deepEqual(left(), ["thu (demo): chưa chạy"]);
  run("src", "thu");
  assert.deepEqual(left(), []);
});

test("W21 2: unresolved commands matter only with mapped checks", t => {
  const { ws, run, left, dir } = checkFixture(t);
  const active = run(".", null, [], "dang_chay");
  run(".", null, [], "mat_dau");
  assert.equal(left().length, 2);
  ws.map!.the = [];
  assert.deepEqual(left(), []);
  rmSync(join(dir(active), "live"));
});

test("W21 3: hidden and broken maps share one warning, removed folders are ignored", t => {
  const { ctx, ws, edit, run, work_id } = checkFixture(t);
  run("src", null, ["a"]);
  ws.label = "khach_hang";
  const phone = as(ctx, PHONE);
  const warning = ["Có phần chưa kiểm được từ ứng dụng này"];
  assert.deepEqual(unchecked(phone, work_id), warning);
  ctx.workspaces.length = 0;
  assert.deepEqual(unchecked(phone, work_id), []);
  ctx.workspaces.push(ws);
  ws.name = "other";
  ws.label = "noi_bo";
  ws.mapError = "hỏng";
  delete ws.map;
  edit("src/a");
  edit("src/b");
  assert.deepEqual(unchecked(phone, work_id), warning);
  ctx.workspaces.push({ ...ws, name: "demo", label: "khach_hang" });
  assert.deepEqual(unchecked(phone, work_id), warning);
  const close = { work_id, expected_revision: 1, outcome: "xong" as const, summary: "Đủ" };
  assert.throws(() => workClose(phone, close), { code: "BAD_TRANSITION" });
  assert.equal(workClose(phone, { ...close, unchecked_reason: "Đã kiểm riêng" }).work.status, "xong");
});

test("W21 7: check directory follows the card or a parent of each edited file", t => {
  const { ws, edit, run, left } = checkFixture(t);
  edit("src/sub/a");
  run(".", "thu");
  run("src/sub", "thu");
  assert.equal(left().length, 1);
  run("src", "thu");
  assert.deepEqual(left(), []);
  ws.map!.the[0]!.path = "";
  edit("src/sub/a");
  edit("src2/b");
  run("src", "thu");
  assert.equal(left().length, 1);
  run("src2", "thu");
  assert.deepEqual(left(), []);
  edit("src/sub/a");
  run("other", "thu");
  assert.equal(left().length, 1);
  run(".", "thu");
  assert.deepEqual(left(), []);
});

test("completion checks use work, workspace, command, edit order, worker finish and real exit status", async t => {
  const { ctx, base, ws, dir, done } = fixture(t);
  ws.map = { skill: [], lenh: { thu: "node -v" }, doc_truoc: [], chi_nguoi_dung: [],
    the: [{ path: ".", sua: "thang", vai_tro: "ma_nguon", chua: "Mã", xong_chay: ["thu"] }] };
  const other = { ...ws, path: join(base, "other"), name: "other" };
  mkdirSync(other.path);
  ctx.workspaces.push(other);
  const work_id = workOpen(ctx, { title: "Một", goal: "Thử" }).work.id;
  const second = workOpen(ctx, { title: "Hai", goal: "Thử" }).work.id;
  const check = (workspace = ws.name, id = work_id) => commandRun(ctx, { workspace, work_id: id, name: "thu" });
  const close = { work_id, outcome: "xong" as const, expected_revision: 1, summary: "Đủ" };
  const left = () => unchecked(ctx, work_id);
  const before = await check();
  for (const w of [ws, other]) writeFileSync(join(w.path, "test.txt"), "cũ");
  const edit = fileChange(ctx, { work_id, changes: [ws, other].map(w => ({
    workspace: w.name, action: "thay", text: "mới", path: "test.txt", expected_hash: sha256("cũ") })) });
  assert.equal(left().length, 2);
  await check(ws.name, second);
  assert.equal(left().length, 2);
  const pass = await check();
  assert.deepEqual(left(), ["thu (other): chưa chạy"]);
  await check(other.name);
  assert.deepEqual(left(), []);
  const record = load(dir(pass));
  for (const [state, code, message] of [["loi", 1, "chạy lỗi"], ["da_huy", 0, "đã hủy"], ["xong", 1, "chạy lỗi"],
    ["dang_chay", null, "đang chạy"]] as const) {
    Object.assign(record.job, { state, exit_code: code, ended_at: state === "dang_chay" ? null : pass.ended_at });
    writeFileSync(join(dir(pass), "live"), "");
    save(dir(pass), { job: record.job, pid: process.pid });
    assert.deepEqual(left(), ["thu (demo): " + message]);
    assert.throws(() => workClose(ctx, close), { code: "BAD_TRANSITION", message: /unchecked_reason/ });
    assert.equal(workGet(ctx, work_id).work.status, "mo");
  }
  rmSync(join(dir(pass), "job.json"));
  assert.match(left().join(), /mất dấu/);
  assert.throws(() => workClose(ctx, close), { code: "BAD_TRANSITION" });
  await check();
  assert.deepEqual(left(), []);
  fileUndo(ctx, { change_id: edit.change_id });
  assert.equal(left().length, 2);
  await check(other.name);
  const worker = await done(await workerStart(ctx, { workspace: ws.name, task: "Kiểm", work_id }));
  assert.ok(worker.changed_count);
  await check(); // Clock still frozen before the worker finished.
  assert.deepEqual(left(), ["thu (demo): chưa chạy"]);
  ctx.clock.t = Date.parse(worker.ended_at!) + 1;
  await check();
  assert.deepEqual(left(), []);
  assert.equal(workClose(ctx, close).work.status, "xong");
  assert.equal(before.exit_code, 0);
  const note = fileChange(ctx, { work_id: second, changes: [{ workspace: ws.name, action: "tao", text: "b", path: "b" }] });
  const quick = quickChange(ctx, { target_id: second, raw: "Xong rồi", action: "xong" });
  assert.match(quick.readback, /thu .*chưa chạy/);
  quickChange(ctx, { target_id: quick.change_id!, raw: "Sửa lại", action: "hoan_tac" });
  const reason = "Không chạy được trong AIO";
  workClose(ctx, { ...close, work_id: second, expected_revision: workGet(ctx, second).work.revision, unchecked_reason: reason });
  const event = ctx.db.prepare("SELECT detail FROM event WHERE object_id=? AND tool='workClose'").get(note.work_id!);
  assert.equal(JSON.parse(String(event?.detail)).unchecked_reason, reason);
  const point = ctx.db.prepare("SELECT body FROM checkpoint WHERE work_id=? ORDER BY rowid DESC LIMIT 1").get(second);
  assert.ok(String(point?.body).includes(reason));
});

test("a project source is evidence, a hidden work or multiple active works are not", t => {
  const { ctx, ws } = fixture(t);
  const project_id = projectSave(ctx, { name: "Bản in", sources: [{ kind: "folder", path: ws.path }] }).project.id;
  const id = workOpen(ctx, { title: "In thử", goal: "So màu", project_id }).work.id;
  const put = (client: typeof ctx.client, path: string) => fileChange(as(ctx, client),
    { changes: [{ workspace: ws.name, path, action: "tao", text: "a" }] }).work_id;
  assert.equal(put(ctx.client, "co.txt"), id);
  assert.equal(put({ ...ctx.client, name: "chatgpt" }, "sai.txt"), null);
  projectSave(ctx, { project_id, expected_revision: 1, label: "khach_hang" });
  const lower = { ...ctx.client, maxLabel: "noi_bo" as const };
  assert.equal(put(lower, "an.txt"), null);
  workOpen(ctx, { title: "In tiếp", goal: "Thử lần hai", workspace: ws.name });
  assert.equal(put(lower, "nhieu.txt"), null);
});
