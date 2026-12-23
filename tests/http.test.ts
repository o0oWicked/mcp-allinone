import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT, type JWK } from "jose";
import { projectSave } from "../src/core/project.ts";
import { workOpen } from "../src/core/work.ts";
import { makeCtx, TOOLS } from "./helpers.ts";

const data = (r: CallToolResult) => JSON.parse(r.content[0]?.type === "text" ? r.content[0].text : "{}") as Record<string, unknown>;
const token = "local-test-token-".repeat(3);
const access = { AIO_ACCESS_TEAM: "offline", AIO_ACCESS_AUD: "aio", AIO_ACCESS_EMAIL: "me@example.test" };
const issuer = "https://offline.cloudflareaccess.com";
const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const openai = { "User-Agent": "openai-mcp/1.0.0 (ChatGPT)" };

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "aio-http-"));
  const ctx = makeCtx({ path: join(home, "data", "aio.db") });
  const env = { ...process.env, AIO_HOME: home, AIO_HTTP_PORT: "0", AIO_HTTP_TOKEN: "",
    AIO_ACCESS_TEAM: "", AIO_ACCESS_AUD: "", AIO_ACCESS_EMAIL: "" };
  const clients: Client[] = [];
  let stop = async () => {};
  t.after(async () => {
    for (const client of clients) await client.close();
    await stop();
    ctx.db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  async function start(jwk?: JWK) {
    const args = jwk ? ["--input-type=module", "-e", `
      import { join } from "node:path";
      import { startHttp } from "./src/server/http.ts";
      import { createLocalJWKSet } from "jose";
      await startHttp(join(process.env.AIO_HOME, "data", "aio.db"),
        createLocalJWKSet({keys:[${JSON.stringify(jwk)}]}));
    `] : ["src/main.ts", "http"];
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", ...args],
      { env: { ...env, ...(jwk ? access : { AIO_HTTP_TOKEN: token }) }, windowsHide: true });
    const closed = once(child, "close");
    stop = async () => { child.kill(); await closed; };
    let stderr = "";
    const url = await new Promise<URL>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("HTTP startup timed out")), 20000);
      child.stderr.on("data", chunk => {
        stderr += chunk;
        const match = stderr.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/);
        if (match) { clearTimeout(timer); resolve(new URL(match[0])); }
      });
      child.once("exit", () => { clearTimeout(timer); reject(new Error(stderr)); });
    });
    return { url, log: () => stderr };
  }
  async function connect(url: URL, auth: Record<string, string>) {
    const client = new Client({ name: "claude-code", version: "1" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: auth } }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [...TOOLS].sort());
    return client;
  }
  return { env, ctx, start, connect };
}

async function post(url: URL, extra: Record<string, string>, body = rpc, chunked = false) {
  const req = request(url, { method: "POST", headers: { ...headers, ...extra } });
  const pending = once(req, "response");
  if (chunked) req.write(body);
  req.end(chunked ? undefined : body);
  const [res] = await pending;
  let text = "";
  for await (const chunk of res) text += chunk;
  assert.equal(res.headers["access-control-allow-origin"], undefined);
  assert.equal(res.headers["mcp-session-id"], undefined);
  return { status: res.statusCode, text };
}

test("HTTP records malformed JSON, SDK errors and throttled 401s without request contents", async t => {
  const { env, start } = setup(t);
  const { url } = await start();
  const auth = { ...openai, Authorization: "Bearer " + token };
  assert.equal((await post(url, auth, "{private.txt")).status, 400);
  assert.equal((await post(url, auth, '{"private":"private.txt"}')).status, 400);
  assert.equal((await post(url, { ...auth, "MCP-Protocol-Version": "unsupported" })).status, 400);
  assert.equal((await post(url, { ...auth, Accept: "application/json" })).status, 406);
  for (let i = 0; i < 15; i++) assert.equal((await post(url, {})).status, 401);
  const dir = join(env.AIO_HOME, "data", "calls");
  const log = readdirSync(dir).sort().map(n => readFileSync(join(dir, n), "utf8")).join("");
  assert.ok(!log.includes(token));
  assert.doesNotMatch(log, /private|unsupported|User-Agent|openai-mcp|Bearer|Parse error/i);
  const entries = log.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(entries.map(e => e.code), ["HTTP_400_JSON", "HTTP_400_SDK", "HTTP_400_SDK", "HTTP_406", ...Array(10).fill("HTTP_401")]);
  assert.ok(entries.every(e => e.tool === "http" && e.via === "http" && !e.ok));

  const backups = join(env.AIO_HOME, "data", "backups");
  const deadline = Date.now() + 15_000;
  const backupCount = () => existsSync(backups) ? readdirSync(backups).length : 0;
  while (backupCount() !== 1 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now())));
  }
  assert.equal(backupCount(), 1);
});

test("HTTP 200 can carry a tool error, and a blocked log cannot break a successful call", async t => {
  const { env, start } = setup(t);
  const { url } = await start();
  const call = (name: string, args: object) => post(url, { ...openai, Authorization: "Bearer " + token },
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }));
  const failed = await call("workspace_inspect", { workspace: "private-folder" });
  assert.equal(failed.status, 200);
  assert.equal(JSON.parse(failed.text).result.isError, true);
  const dir = join(env.AIO_HOME, "data", "calls");
  const raw = readFileSync(join(dir, readdirSync(dir)[0]!), "utf8");
  assert.doesNotMatch(raw, /private-folder|Không thấy/);
  const entry = JSON.parse(raw);
  assert.deepEqual([entry.via, entry.client, entry.tool, entry.ok], ["http", "chatgpt", "workspace_inspect", false]);
  rmSync(dir, { recursive: true });
  writeFileSync(dir, "blocked");
  const success = await call("agenda_get", {});
  assert.equal(success.status, 200);
  assert.ok(!JSON.parse(success.text).result.isError);
  assert.match(success.text, /git_changes/);
});

test("a replayed question stops naming a project that is no longer visible", async t => {
  const { ctx, start, connect } = setup(t);
  const a = projectSave(ctx, { name: "Vườn Hồng" }).project;
  projectSave(ctx, { name: "Vườn-Hồng" });
  const { url } = await start();
  const client = await connect(url, { Authorization: "Bearer " + token });
  const ask = { name: "note_capture", arguments: { raw: "ghi", project: "vuonhong", op_id: "r1" } };
  assert.match(JSON.stringify(await client.callTool(ask)), /Vườn Hồng/);
  projectSave(ctx, { project_id: a.id, expected_revision: a.revision, label: "khach_hang" });
  const again = await client.callTool(ask) as CallToolResult;
  assert.equal(data(again).code, "FORBIDDEN");
  assert.doesNotMatch(JSON.stringify(again), /Vườn Hồng/);
});

test("HTTP refuses absent, weak, partial or mixed authentication", t => {
  const { env } = setup(t);
  for (const config of [{}, { AIO_HTTP_TOKEN: "short" }, { AIO_ACCESS_TEAM: "offline" }, { ...access, AIO_HTTP_TOKEN: token }]) {
    const child = spawnSync(process.execPath, ["src/main.ts", "http"],
      { env: { ...env, ...config }, encoding: "utf8", timeout: 20000 });
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /AIO_HTTP_TOKEN/);
  }
});

test("HTTP token, request boundaries, one tool set and the clearance of the client", async t => {
  const { ctx, start, connect } = setup(t);
  const secret = "Riêng khách hàng";
  const { work } = workOpen(ctx, { title: secret, goal: secret, packs: ["erp"], due_at: "2000-02-01" });
  workOpen(ctx, { title: "Mục hiển thị", goal: "x", due_at: "2000-01-01" });
  const { url, log } = await start();
  const auth = { Authorization: "Bearer " + token, ...openai };
  const denied = { status: 401, text: "" };
  const rejected: Record<string, string>[] = [{}, { Authorization: "Bearer wrong" }, { ...auth, Host: "other.test" },
    { ...auth, Origin: "https://other.test" }, { ...auth, Origin: "null" }];
  for (const extra of rejected) assert.deepEqual(await post(url, extra), denied);
  assert.equal((await post(url, { ...auth, Origin: url.origin })).status, 200);
  assert.match(log(), /AIO HTTP 401 5/);
  assert.ok(!log().includes(token));
  for (const chunked of [true, false]) {
    assert.equal((await post(url, auth, "x".repeat(4 * 1024 * 1024 + 1), chunked)).status, 413);
  }
  const client = await connect(url, auth);
  assert.equal(data(await client.callTool({ name: "work_open", arguments: { work_id: work.id } }) as CallToolResult).code, "FORBIDDEN");
  const agenda = await client.callTool({ name: "agenda_get", arguments: {} });
  assert.match(JSON.stringify(agenda), /Mục hiển thị/);
  assert.ok(!JSON.stringify(agenda).includes(secret));
  assert.ok(!JSON.stringify(agenda).includes(work.id));
  const attempt = await client.callTool({ name: "note_capture", arguments: { raw: "Thử gắn", work_id: work.id } }) as CallToolResult;
  assert.ok(!JSON.stringify(attempt).includes(secret));
  assert.equal(data(attempt).work, null);
  assert.equal((data(attempt).note as { client: string }).client, "chatgpt");
  for (const bad of [{ label: "khach_hang" }, { client: "claude-code" }]) {
    const result = await client.callTool({ name: "note_capture", arguments: { raw: "X", ...bad } }) as CallToolResult;
    assert.equal(result.isError, true);
    assert.equal(data(result).code, "INVALID");
  }
  const { project } = projectSave(ctx, { name: "Dự án đổi nhãn" });
  const retry = { name: "note_capture", arguments: { raw: "Nội dung chỉ xem lúc đầu", project: project.id, op_id: "same" } };
  assert.match(JSON.stringify(await client.callTool(retry)), /Nội dung chỉ xem lúc đầu/);
  projectSave(ctx, { project_id: project.id, expected_revision: project.revision, label: "khach_hang" });
  const hidden = await client.callTool(retry) as CallToolResult;
  assert.equal(data(hidden).code, "FORBIDDEN");
  assert.doesNotMatch(JSON.stringify(hidden), /Nội dung chỉ xem lúc đầu/);
});

test("Access accepts only signed RS256 for this team, audience and exact email, with expiry", async t => {
  const { start, connect, ctx } = setup(t);
  const pair = await generateKeyPair("RS256");
  const { url, log } = await start(await exportJWK(pair.publicKey));
  ctx.now = Date.now;
  const now = Math.floor(ctx.now() / 1000);
  const claims = { iss: issuer, aud: access.AIO_ACCESS_AUD, email: access.AIO_ACCESS_EMAIL, exp: now + 300 };
  const signed = (overrides = {}, key = pair.privateKey) => new SignJWT({ ...claims, ...overrides })
    .setProtectedHeader({ alg: "RS256" }).sign(key);
  const header = (jwt: string) => ({ "Cf-Access-Jwt-Assertion": jwt });
  const wrongKey = await generateKeyPair("RS256");
  const invalid = ["bad", await signed({ exp: now - 60 }), await signed({ exp: undefined }), await signed({ aud: "other" }),
    await signed({ email: "ME@example.test" }), await signed({ iss: "https://example.test" }),
    await signed({}, wrongKey.privateKey), new UnsecuredJWT(claims).encode()];
  for (const extra of [{}, ...invalid.map(header)]) {
    assert.deepEqual(await post(url, extra), { status: 401, text: "" });
  }
  await connect(url, header(await signed()));
  assert.equal((await post(url, { ...header(await signed()), Host: "aio.example.test", Origin: "https://chat.example.test" })).status, 200);
  assert.ok(log().includes("AIO HTTP 401 " + (invalid.length + 1)));
  assert.ok(!log().includes(claims.email));
});

test("the same folders and rights reach a remote client, and console changes hold from the next call", async t => {
  const { env, start, connect } = setup(t);
  const home = env.AIO_HOME;
  for (const d of ["config", "giay/DangLam", "khach"]) mkdirSync(join(home, d), { recursive: true });
  const folders = (rights: string) => writeFileSync(join(home, "config", "workspaces.yaml"), `
- { ten: giay, duong_dan: '${join(home, "giay")}', quyen: [${rights}], nhan: noi_bo }
- { ten: khach, duong_dan: '${join(home, "khach")}', quyen: [doc], nhan: khach_hang }`);
  folders("doc, sua");
  const { url } = await start();
  const client = await connect(url, { Authorization: "Bearer " + token, ...openai });
  const call = async (name: string, args: object) => data(await client.callTool({ name, arguments: args as never }) as CallToolResult);
  assert.match(client.getInstructions()!, /- giay/);
  assert.doesNotMatch(client.getInstructions()!, /khach/);
  assert.equal((await call("workspace_inspect", { workspace: "khach" })).code, "NOT_FOUND");
  const made = await call("file_change", { changes: [{ workspace: "giay", path: "DangLam/a.md", action: "tao", text: "password = 'GiuNguyen12'" }] });
  assert.equal(readFileSync(join(home, "giay/DangLam/a.md"), "utf8"), "password = 'GiuNguyen12'");
  await call("file_change", { undo_change_id: made.change_id });
  assert.equal(existsSync(join(home, "giay/DangLam/a.md")), false);
  writeFileSync(join(home, "config", "clients.yaml"), "chatgpt: khach_hang\n");
  assert.ok((await call("workspace_inspect", { workspace: "khach" })).entries);
  for (const agent of ["Google-Gemini-MCP/1.0", "node", "openai gemini"]) {
    const other = await connect(url, { Authorization: "Bearer " + token, "User-Agent": agent });
    assert.equal(data(await other.callTool({ name: "workspace_inspect", arguments: { workspace: "khach" } }) as CallToolResult).code, "NOT_FOUND", agent);
    const { note } = data(await other.callTool({ name: "note_capture", arguments: { raw: "ghi" } }) as CallToolResult) as { note: { client: string } };
    assert.equal(note.client, agent.startsWith("Google") ? "gemini" : "ung-dung-khac");
  }
  folders("doc");
  assert.equal((await call("file_change", { changes: [{ workspace: "giay", path: "b.md", action: "tao", text: "x" }] })).code, "FORBIDDEN");
  writeFileSync(join(home, "config", "workspaces.yaml"), "- {");
  const broken = await call("agenda_get", {});
  assert.match(JSON.stringify(broken.nhac), /sổ việc vẫn dùng được/);
});
