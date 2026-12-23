import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server/tools.ts";
import { logEvent } from "../src/core/db.ts";
import { instructions } from "../src/core/skills.ts";
import { makeCtx, removeTestDir, testHomeEnv, TOOLS } from "./helpers.ts";

const main = "src/main.ts";

test("two SDK processes share work, bind verified quotes per client, and keep stdout clean", async t => {
  const home = mkdtempSync(join(tmpdir(), "aio-stdio-"));
  const ctx = makeCtx({ path: join(home, "data", "aio.db") });
  const env = testHomeEnv(home);
  const clients: Client[] = [];
  const errors: Error[] = [];
  t.after(async () => {
    await Promise.all(clients.map(c => c.close()));
    ctx.db.close();
    await removeTestDir(home);
    assert.deepEqual(errors, []);
  });
  async function connect(name: string) {
    const client = new Client({ name: "ignored", version: "1" });
    clients.push(client);
    client.onerror = e => errors.push(e);
    await client.connect(new StdioClientTransport({ command: process.execPath, env,
      args: ["--disable-warning=ExperimentalWarning", main, "stdio", "--client", name] }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), [...TOOLS].sort());
    for (const tool of tools) {
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal("session_id" in tool.inputSchema.properties!, !tool.annotations?.readOnlyHint && tool.name !== "job_cancel", tool.name);
    }
    return async (name: string, args: Record<string, unknown>, fail = false) => {
      const result = await client.callTool({ name, arguments: args }) as CallToolResult;
      assert.equal(!!result.isError, fail, JSON.stringify(result.content));
      // Clients disagree on which field the model sees when both are sent.
      assert.equal(result.structuredContent, undefined);
      const text = result.content.map(c => c.type === "text" ? c.text : "").join("");
      return { data: JSON.parse(text) as Record<string, unknown>, text };
    };
  }
  const [claude, codex] = await Promise.all([connect("claude-code"), connect("codex-cli")]);
  const session_id = "session-123";
  function command(args: string[], input = "") {
    const child = spawnSync(process.execPath, [main, ...args], { env: { ...process.env, ...env }, input, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  }
  const hook = (event: string, prompt?: string) => command(["hook", "--client", "claude-code", "--event", event],
    JSON.stringify({ session_id, prompt }));
  assert.match(hook("SessionStart"), /session-123/);
  const goal = "Giao tài liệu trước thứ sáu";
  const opened = await claude("work_open", { session_id, title: "Tài liệu", goal, criteria: ["token=abcdef"] });
  const work_id = (opened.data.work as { id: string }).id;
  assert.match(String(opened.data.text), /Giao tài liệu/);
  assert.doesNotMatch(JSON.stringify(opened), /abcdef/);
  assert.match(JSON.stringify(opened), /đã che/);
  assert.equal((await claude("work_open", { title: "Y", goal: "Y", project: "không có" }, true)).data.code, "NOT_FOUND");
  const update = await claude("work_update", { session_id, work_id, expected_revision: 1, checkpoint: { body: "Đã đọc" } });
  assert.match(update.text, /work_decide/);
  const stale = await codex("work_update", { work_id, expected_revision: 1, title: "Cũ" }, true);
  assert.equal(stale.data.code, "STALE_REVISION");
  assert.equal((stale.data.detail as { current: { revision: number } }).current.revision, 2);
  const quote = "Chốt gửi bản tiếng Việt cho cả nhóm.";
  assert.equal(hook("UserPromptSubmit", quote), "");
  const decision = { session_id, work_id, body: "Gửi bản tiếng Việt", quote };
  const verified = await claude("work_decide", decision);
  assert.equal(verified.data.verified, true);
  const resumed = await codex("work_open", { work_id });
  assert.ok(String(resumed.data.text).includes(goal));
  assert.match(String(resumed.data.text), /Gửi bản tiếng Việt/);
  const mismatch = await codex("work_decide", decision);
  assert.match(mismatch.text, /bỏ qua session_id/);
  assert.equal(mismatch.data.verified, false);
  assert.equal(ctx.db.prepare("SELECT session_id FROM event WHERE client='codex-cli' ORDER BY id DESC LIMIT 1").get()?.session_id, null);
  const closed = await claude("work_close", { session_id, work_id, expected_revision: 2, outcome: "huy", summary: "Đã thay kế hoạch" });
  assert.doesNotMatch(closed.text, /work_decide/);
  for (const invalid of [{ label: "ca_nhan" }, { client: "chatgpt" }, { risk: "R9" }]) {
    assert.equal((await claude("work_open", { work_id, ...invalid }, true)).data.code, "INVALID");
  }
  await claude("note_capture", { raw: "X", new_work: { title: "X", said_clearly: true, extra: true } }, true);
  const copy = JSON.parse(command(["backup"]));
  assert.equal(copy.path.startsWith(join(home, "data", "backups")), true);
  const check = JSON.parse(command(["check-backup", copy.path]));
  assert.equal(check.ok, true);
  assert.equal(check.counts.work, 1);
});

test("public guidance uses registered tool names and keeps job observation read-only", async t => {
  const ctx = makeCtx();
  const server = createServer(ctx);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); ctx.db.close(); });
  await server.connect(b);
  await client.connect(a);
  const { tools } = await client.listTools();
  const names = new Set(tools.map(tool => tool.name));
  assert.equal(names.size, 21);
  assert.doesNotMatch(JSON.stringify([tools, instructions([])]), /job_manage/);
  assert.match(tools.find(t => t.name === "note_capture")!.description!, /mỗi mốc.*reminders/i);
  for (const tool of tools) {
    const destructive = ["work_update", "work_decide", "work_close", "note_capture", "quick_change", "memory_record",
      "file_change", "command_run", "worker_start", "job_cancel"].includes(tool.name);
    assert.equal(tool.annotations?.destructiveHint, destructive, tool.name);
    if (tool.name === "job_get") assert.equal(tool.annotations?.readOnlyHint, true);
  }
  t.diagnostic(`Khai báo ${tools.length} công cụ: ${Buffer.byteLength(JSON.stringify(tools))} byte`);
  const texts = [instructions([]), ...tools.map(tool => tool.description ?? "")];
  for (const tool of tools) {
    JSON.stringify(tool.inputSchema, (key, value) => {
      if (key === "description") texts.push(value);
      return value;
    });
  }
  for (const path of globSync("packs/*/skills/*/SKILL.md")) {
    const body = readFileSync(path, "utf8");
    assert.match(body, /work_update.*work_close/);
    texts.push(body);
  }
  for (const path of globSync(["src/core/*.ts", "src/adapters/*.ts", "src/assistant/*.ts", "src/hooks/*.ts", "src/server/tools.ts", "src/jobs/runner.ts"])) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      // Exclude identifiers in code and the historical operation names stored in events.
      for (const m of line.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"|`([^`]*)`|'([^']*)'/gu)) {
        const value = (m[1] ?? m[2] ?? m[3]!).replace(/\$\{[^}]*\}/g, "");
        if (/[À-ỹ]/u.test(value)) texts.push(value);
      }
    }
  }
  const family = /\b(?:work|context|agenda|note|quick|memory|workspace|file|git|document|command|worker|job|skill)(?:_[a-z]+(?:_[a-z]+)*|[A-Z][a-zA-Z]*)\b/g;
  const fields = new Set(["work_id", "job_id", "note_id", "work_label", "workspace_label", "file_hash"]);
  for (const text of texts) {
    for (const name of text.match(family) ?? []) assert.ok(fields.has(name) || names.has(name), name + " trong " + text);
  }
});

test("log only operational fields, including invalid arguments and both transports", async t => {
  const home = mkdtempSync(join(tmpdir(), "aio-call-"));
  const ctx = makeCtx({ path: join(home, "aio.db"), client: { name: "chatgpt", maxLabel: "noi_bo", sessionId: null } });
  t.after(() => { ctx.db.close(); rmSync(home, { recursive: true, force: true }); });
  for (const via of ["http", "stdio"] as const) {
    const server = createServer(ctx, undefined, via);
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    try {
      const raw = "Nội dung riêng";
      const call = async (args: Record<string, unknown>) =>
        client.callTool({ name: "work_open", arguments: args }) as Promise<CallToolResult>;
      assert.equal((await call({ extra: raw })).isError, true);
      const result = await call({ title: raw, goal: raw, op_id: via });
      const text = result.content[0]!;
      assert.ok(text.type === "text" && JSON.parse(text.text).op_id === via);
      await assert.rejects(client.callTool({ name: "absent", arguments: { raw } }), /danh sách.*đổi.*tải lại.*đoạn chat mới/i);
    } finally { await client.close(); await server.close(); }
  }
  const dir = join(home, "calls");
  const log = readdirSync(dir).sort().map(p => readFileSync(join(dir, p), "utf8")).join("");
  assert.doesNotMatch(log, /Nội dung riêng|Kiểm tra|extra|raw/);
  const entries = log.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(entries.length, 6);
  for (const via of ["http", "stdio"]) {
    const rows = entries.filter(r => r.via === via);
    assert.deepEqual(rows.map(r => r.code), ["INVALID", undefined, "INVALID"]);
    assert.deepEqual(rows.map(r => r.ok), [false, true, false]);
    assert.ok(rows.every(r => r.ms >= 0 && r.bytes_in > 0 && r.bytes_out > 0 && r.client === "chatgpt"));
  }
});

test("old job calls are logged by their original name", async t => {
  const home = mkdtempSync(join(tmpdir(), "aio-old-"));
  const ctx = makeCtx({ path: join(home, "aio.db") });
  const server = createServer(ctx);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close(); await server.close(); ctx.db.close();
    rmSync(home, { recursive: true, force: true });
  });
  await server.connect(b);
  await client.connect(a);
  const call = async (args: object) => {
    const r = await client.callTool({ name: "job_manage", arguments: { ...args } }) as CallToolResult;
    const block = r.content[0]!;
    assert.ok(block.type === "text");
    assert.match(block.text, /job_get.*job_cancel/);
    return JSON.parse(block.text);
  };
  assert.deepEqual((await call({ cancel: false, from_line: 1, limit: 2 })).jobs, []);
  assert.equal((await call({ cancel: true })).code, "INVALID");
  assert.equal((await call({ cancel: true, job_id: "job_missing" })).code, "NOT_FOUND");
  const job_id = "job_1234567890";
  logEvent(ctx, "commandRun", job_id, "start", { label: "noi_bo" });
  const folder = join(home, "jobs", job_id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "output.txt"), "một\nhai\nba");
  const page = { job_id, from_line: 2, limit: 1 };
  assert.equal((await call(page)).output, "hai");
  assert.equal((await call({ ...page, cancel: true })).output, "một\nhai\nba");
  const dir = join(home, "calls");
  const rows = readdirSync(dir).flatMap(p => readFileSync(join(dir, p), "utf8").trim().split("\n"));
  assert.deepEqual(rows.map(s => JSON.parse(s).tool), Array(5).fill("job_manage"));
});

test("note batches validate, replay and respect a raised label", async t => {
  const ctx = makeCtx({ client: { name: "chatgpt", maxLabel: "noi_bo", sessionId: null } });
  const server = createServer(ctx);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); ctx.db.close(); });
  await server.connect(b);
  await client.connect(a);
  const call = async (args: object) => {
    const r = await client.callTool({ name: "note_capture", arguments: { raw: "mai", ...args } }) as CallToolResult;
    const block = r.content[0]!;
    assert.ok(block.type === "text");
    return JSON.parse(block.text);
  };
  const reminders = Array.from({ length: 10 }, (_, i) => ({ text: "mục " + i, remind_at: "2026-12-24T08:30" }));
  assert.equal((await call({ reminders: [...reminders, reminders[0]] })).code, "INVALID");
  const input = { op_id: "batch", reminders };
  const first = await call(input);
  assert.equal(first.reminders.length, 10);
  assert.deepEqual(await call(input), first);
  ctx.db.prepare("UPDATE note SET label='khach_hang' WHERE id=?").run(first.note.id);
  assert.equal((await call(input)).code, "FORBIDDEN");
  assert.equal((await call({ reminder: reminders[0] })).reminder.text, "mục 0");
  const partial = await call({ raw: "hai mốc", reminders: [{ text: "gọi lại", remind_at: "" }, reminders[1]] });
  assert.equal(partial.reminders?.length, 1);
  assert.match(partial.questions[0], /gọi lại/);
});

test("only a verified session may infer the work, replay keeps the first binding and the original step", async t => {
  const home = mkdtempSync(join(tmpdir(), "aio-link-"));
  const path = join(home, "files");
  mkdirSync(path);
  const ctx = makeCtx({ path: join(home, "ledger", "aio.db"), client: { name: "claude-code", maxLabel: "noi_bo", sessionId: null },
    workspaces: [{ name: "demo", rights: ["doc", "sua"], label: "noi_bo", path }] });
  const server = createServer(ctx);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    ctx.db.close();
    rmSync(home, { recursive: true, force: true });
  });
  await server.connect(b);
  await client.connect(a);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args }) as CallToolResult;
    const first = r.content[0]!;
    assert.ok(first.type === "text" && !r.isError, JSON.stringify(r.content));
    return JSON.parse(first.text);
  };
  const session_id = "session-a";
  ctx.db.prepare("INSERT INTO session(id,client,started_at,last_seen) VALUES(?,?,?,?)")
    .run(session_id, ctx.client.name, "2026-01-01", "2026-01-01");
  const open = { session_id, workspace: "demo", title: "Soạn", goal: "Đọc", next_step: "Gửi bản thử", criteria: ["Đọc lại"] };
  const first = await call("work_open", open);
  const change = (path: string) => ({ changes: [{ workspace: "demo", path, action: "tao", text: "Đã đọc" }] });
  for (const session_id of [undefined, "chua-xac-thuc"]) {
    const free = await call("file_change", { session_id, ...change((session_id ?? "khong") + ".txt") });
    assert.equal(free.work_id, null);
    assert.match(free.nhac.join(" "), /Chưa gắn việc/);
  }
  const request = { session_id, op_id: "ghi", ...change("moc.txt") };
  const linked = await call("file_change", request);
  assert.equal(linked.work_id, first.work_id);
  assert.ok(linked.nhac.join(" ").includes(first.work_id));
  assert.match(linked.readback, /file_change.*undo_change_id/);
  const update = await call("work_update", { work_id: first.work_id, expected_revision: 1, checkpoint: { body: "Đã đọc" },
    results: [{ criterion_id: first.criteria[0].id, status: "dat", evidence: "Đủ trang" }] });
  assert.match(update.nhac.join(" "), /Gửi bản thử/);
  await call("work_close", { work_id: first.work_id, expected_revision: 2, outcome: "xong", summary: "Đủ trang" });
  const second = await call("work_open", open);
  assert.notEqual(second.work_id, first.work_id);
  assert.deepEqual(await call("file_change", request), linked);
  assert.equal(ctx.db.prepare("SELECT count(*) n FROM event WHERE tool='file_change' AND object_id=?").get(first.work_id)?.n, 1);
});
