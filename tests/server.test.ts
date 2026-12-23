import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { makeCtx, TOOLS } from "./helpers.ts";

const main = "src/main.ts";

test("two SDK processes share work, bind verified quotes per client, and keep stdout clean", async t => {
  const home = mkdtempSync(join(tmpdir(), "aio-stdio-"));
  const ctx = makeCtx({ path: join(home, "data", "aio.db") });
  const env = { AIO_HOME: home };
  const clients: Client[] = [];
  const errors: Error[] = [];
  t.after(async () => {
    await Promise.all(clients.map(c => c.close()));
    ctx.db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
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
      assert.equal("session_id" in tool.inputSchema.properties!, !tool.annotations?.readOnlyHint && tool.name !== "job_manage", tool.name);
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
