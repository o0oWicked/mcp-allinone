import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, watch, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { memoryRecord } from "../src/core/memory.ts";
import { logCall } from "../src/core/calls.ts";
import { openDb } from "../src/core/db.ts";
import { recordPrompt } from "../src/core/prompts.ts";
import type { Ctx } from "../src/core/types.ts";
import { MAIN } from "../src/dashboard/attach.ts";
import { runOpener, startDashboard, type Dashboard, type Options } from "../src/dashboard/server.ts";

const root = mkdtempSync(join(tmpdir(), "aio-dash-"));
const home = join(root, "home");
const folder = join(root, "DuAn");
const erp = join(root, "Bravo-thu");
const yamlPath = join(home, "config", "workspaces.yaml");
const printed: string[] = [];
let dash: Dashboard;
let base = "";
let token = "";
/** The session key the page keeps and sends itself; there is no cookie. */
let key = "";

const options: Options = { port: 0, open: false, userHome: join(root, "user"), claude: async () => ({ code: 0, out: "" }) };

/** Collects what the console prints while it starts. */
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const { log, error } = console;
  console.log = console.error = (...a: unknown[]) => void printed.push(a.join(" "));
  try { return await run(); } finally { console.log = log; console.error = error; }
}

before(async () => {
  for (const dir of [folder, erp, join(home, "config"), join(root, "user")]) mkdirSync(dir, { recursive: true });
  writeFileSync(yamlPath, `# ghi chú đầu file\n# ghi chú của mục một\n- ten: mot\n  duong_dan: '${folder}' # cạnh đường dẫn\n  quyen: [doc]\n  nhan: noi_bo\n`);
  dash = await quietly(() => startDashboard(home, options));
  const url = new URL(dash.url!);
  base = url.origin;
  token = url.hash.slice(3);
});
after(async () => {
  await dash.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 10 });
});

interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: any; text: string }
/** node:http rather than fetch, so a test can lie about Host. */
function send(method: string, path: string, o: { body?: unknown; headers?: Record<string, string | undefined> } = {}): Promise<Reply> {
  const post = method === "POST";
  const headers: Record<string, string | undefined> = {
    "x-aio": "1", ...(key && { "x-aio-session": key }), ...(post && { origin: base, "content-type": "application/json" }), ...o.headers,
  };
  const clean = Object.fromEntries(Object.entries(headers).filter((e): e is [string, string] => e[1] !== undefined));
  return new Promise((done, fail) => {
    const req = request(base + path, { method, headers: clean }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let body: unknown = null;
        try { body = JSON.parse(text); } catch { /* a page, not JSON */ }
        done({ status: res.statusCode!, headers: res.headers, body, text });
      });
    });
    req.on("error", fail);
    req.end(post ? JSON.stringify(o.body ?? {}) : undefined);
  });
}
const get = async (path: string) => {
  const r = await send("GET", path);
  assert.equal(r.status, 200, `${path}: ${r.text}`);
  return r.body;
};
const post = async (path: string, body?: unknown) => {
  const r = await send("POST", path, { body });
  assert.equal(r.status, 200, `${path}: ${r.text}`);
  return r.body;
};

test("the token is not printed; without a browser it is left in a file", () => {
  assert.ok(token.length >= 40);
  assert.ok(!printed.join("\n").includes(token));
  assert.match(printed.join("\n"), /dashboard-secret-link\.txt/);
  assert.equal(readFileSync(join(home, "data", "dashboard-secret-link.txt"), "utf8").trim(), dash.url);
});

test("the page is served with a strict policy and no inline script or HTML injection", async () => {
  const page = await send("GET", "/");
  assert.equal(page.status, 200);
  const csp = String(page.headers["content-security-policy"]);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self';/);
  assert.doesNotMatch(csp, /unsafe/);
  assert.equal(page.headers["access-control-allow-origin"], undefined);
  assert.doesNotMatch(page.text, /<script(?![^>]*\bsrc=)|\son\w+=|style=/i);
  for (const path of ["/app.js", "/style.css"]) assert.equal((await send("GET", path)).status, 200);
  assert.doesNotMatch((await send("GET", "/app.js")).text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  assert.doesNotMatch((await send("GET", "/style.css")).text + page.text, /https?:\/\//);
  assert.equal((await send("GET", "/../server.ts")).status, 401, "nothing else is a static file");
});

test("nothing answers without the right token and session key", async () => {
  assert.equal((await send("GET", "/api/folders")).status, 401);
  assert.equal((await send("GET", "/api/folders/browse")).status, 401);
  assert.equal((await send("POST", "/api/folders/full")).status, 401);
  assert.equal((await send("POST", "/api/session", { body: { token: "sai" } })).status, 401);
  assert.equal((await send("POST", "/api/session", { body: {} })).status, 401);
  const ok = await send("POST", "/api/session", { body: { token } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["set-cookie"], undefined, "a cookie would also be sent to every other port on this machine");
  const given: string = ok.body.key;
  assert.ok(given.length >= 40 && given !== token, "the key is not the token");
  assert.equal((await send("GET", "/api/folders", { headers: { "x-aio-session": given.slice(0, -2) } })).status, 401);
  assert.equal((await send("GET", "/api/folders", { headers: { cookie: `aio_${new URL(base).port}=${given}` } })).status, 401, "a cookie is not accepted");
  key = given;
  assert.equal((await send("GET", "/api/folders")).status, 200);
  for (const path of ["/api/folders", "/api/khong-co"])
    assert.equal((await send("GET", path, { headers: { "x-aio": undefined } })).status, 403, path);
  assert.equal((await send("GET", "/api/ping", { headers: { "x-aio": undefined, "x-aio-session": undefined } })).status, 200);
});

test("foreign hosts, origins and forged changes are refused", async () => {
  const port = new URL(base).port;
  for (const host of ["evil.example", `localhost:${port}`, "127.0.0.1"])
    assert.equal((await send("GET", "/api/folders", { headers: { host } })).status, 403, host);
  assert.equal((await send("GET", "/api/folders", { headers: { origin: "http://evil.example" } })).status, 403);
  for (const headers of [{ "x-aio": undefined }, { origin: undefined }, { origin: "null" }, { "content-type": "text/plain" }])
    assert.equal((await send("POST", "/api/prompts/delete", { headers })).status, 403, JSON.stringify(headers));
  const preflight = await send("OPTIONS", "/api/folders", { headers: { origin: "http://evil.example", "access-control-request-method": "POST" } });
  assert.equal(preflight.headers["access-control-allow-origin"], undefined);
  assert.equal((await send("GET", "/api/khong-co")).status, 404);
  const big = await send("POST", "/api/projects", { body: { name: "x".repeat(200_000) } });
  assert.notEqual(big.status, 200);
});

test("folders: add, edit and remove keep comments and the previous file", async () => {
  const first = await get("/api/folders");
  assert.deepEqual(first.entries.map((e: any) => [e.ten, e.loi]), [["mot", null]]);
  const added = await post("/api/folders", { hash: first.hash, action: "them", ten: "hai", duong_dan: erp, nhan: "khach_hang" });
  assert.equal(added.entries.length, 2);
  for (const level of ["lenh", "tat_ca"]) {
    const r = await send("POST", "/api/folders/level", { body: { hash: added.hash, index: 0, level } });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /xác nhận/);
  }
  assert.equal((await send("POST", "/api/folders/level", { body: { hash: added.hash, index: 1, level: "tat_ca", confirm: true } })).status, 403);
  let text = readFileSync(yamlPath, "utf8");
  for (const kept of ["# ghi chú đầu file", "# ghi chú của mục một", "# cạnh đường dẫn", "quyen: [doc]"]) assert.ok(text.includes(kept), kept);
  assert.equal(readdirSync(join(home, "data", "settings-backup")).length, 1);

  const stale = await send("POST", "/api/folders", { body: { hash: first.hash, action: "bo", index: 0 } });
  assert.equal(stale.status, 409);
  const lower = { hash: added.hash, action: "sua", index: 0, ten: "một", duong_dan: folder, nhan: "ca_nhan" };
  const asked = await send("POST", "/api/folders", { body: lower });
  assert.equal(asked.status, 400);
  assert.match(asked.body.error.message, /Hạ nhãn/, "lowering a label asks first");
  const edited = await post("/api/folders", { ...lower, ha_nhan: true });
  assert.equal(edited.entries[0].nhan, "ca_nhan");
  text = readFileSync(yamlPath, "utf8");
  assert.ok(text.includes("# cạnh đường dẫn"));

  for (const bad of [{ ten: "x", duong_dan: join(root, "khong-co") }, { ten: "HAI", duong_dan: folder }, { ten: "x", duong_dan: "C:\\" }, { ten: " ", duong_dan: folder }]) {
    const r = await send("POST", "/api/folders", { body: { hash: edited.hash, action: "them", nhan: "noi_bo", ...bad } });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal(readFileSync(yamlPath, "utf8"), text, "a rejected change leaves the file as it was");
  assert.deepEqual(readdirSync(join(home, "config")), ["workspaces.yaml"], "no temp files left");
});

test("folders: a broken entry is shown and can be removed", async () => {
  const good = readFileSync(yamlPath, "utf8");
  writeFileSync(yamlPath, good + `- ten: mat\n  duong_dan: '${join(root, "da-xoa")}'\n  quyen: [doc]\n  nhan: noi_bo\n`);
  const list = await get("/api/folders");
  assert.ok(list.loi);
  assert.equal(list.entries[2].loi !== null, true);
  const fixed = await post("/api/folders", { hash: list.hash, action: "bo", index: 2 });
  assert.equal(fixed.loi, null);
  writeFileSync(yamlPath, "a: b: c\n");
  const broken = await get("/api/folders");
  assert.ok(broken.loi);
  assert.equal((await send("POST", "/api/folders", { body: { hash: broken.hash, action: "them", ten: "x", duong_dan: folder, nhan: "noi_bo" } })).status, 400);
  assert.equal(readFileSync(yamlPath, "utf8"), "a: b: c\n");
  assert.equal((await get("/api/today")).need_you.length, 0, "the other pages keep working");
  writeFileSync(yamlPath, good);
});

test("projects go through projectSave", async () => {
  assert.equal((await get("/api/projects")).seed_exists, false);
  await post("/api/projects", { name: "Truyện", aliases: ["comic"], sources: [{ kind: "folder", path: folder }] });
  writeFileSync(join(home, "config", "projects.yaml"), "[]\n");
  const d = await get("/api/projects");
  assert.equal(d.seed_exists, true);
  assert.equal(d.projects[0].sources[0].path, folder);
  const stale = await send("POST", "/api/projects", { body: { project_id: d.projects[0].id, expected_revision: 9, goal: "x" } });
  assert.equal(stale.status, 409);
  assert.equal((await send("POST", "/api/projects", { body: { name: "y", revision: 1 } })).status, 400, "unknown fields are refused");
  assert.equal(readFileSync(join(home, "config", "projects.yaml"), "utf8"), "[]\n");
});

test("attach: known folders only, a sensitive one needs its name, and a locked one is refused", async () => {
  const kin = join(root, "Khach-thu"), khoa = join(root, "ThamKhao");
  const before = readFileSync(yamlPath, "utf8");
  for (const dir of [kin, khoa]) mkdirSync(dir);
  writeFileSync(yamlPath, before + `- ten: kin\n  duong_dan: '${kin}'\n  quyen: [doc]\n  nhan: khach_hang\n`
    + `- ten: khoa\n  duong_dan: '${khoa}'\n  quyen: [doc]\n  nhan: noi_bo\n  chi_doc: true\n`);
  const at = async (name: string) => (await get("/api/attach")).folders.find((f: any) => f.name === name);
  const change = (path: string, action: string, confirm?: string) =>
    send("POST", "/api/attach", { body: { path, app: "codex", action, ...(confirm && { confirm }) } });

  assert.deepEqual((await get("/api/attach")).folders.map((f: any) => f.name).sort(), ["Bravo-thu", "DuAn", "Khach-thu", "ThamKhao"]);
  assert.equal((await change(root, "gan")).status, 403);
  assert.deepEqual([(await at("Bravo-thu")).sensitive.length, (await at("Khach-thu")).sensitive.length], [2, 1]);

  // An ERP folder is locked whatever the file says; typing its name does not open it.
  for (const [path, name, why] of [[erp, "Bravo-thu", /giống hệ thống ERP/], [khoa, "ThamKhao", /khóa chỉ đọc/]] as const) {
    assert.match((await at(name)).refuse.gan, why);
    assert.equal((await at(name)).refuse.go, null, "it can still be detached");
    assert.equal((await change(path, "gan", name)).status, 403);
    assert.equal((await send("GET", `/api/attach/plan?${new URLSearchParams({ path, app: "codex", action: "gan" })}`)).status, 403);
    assert.equal(existsSync(join(path, ".codex")), false);
  }

  for (const confirm of [undefined, "khach", "DuAn"]) assert.equal((await change(kin, "gan", confirm)).status, 403, String(confirm));
  assert.equal(existsSync(join(kin, ".codex")), false);
  const plan = await get(`/api/attach/plan?${new URLSearchParams({ path: kin, app: "codex", action: "gan" })}`);
  assert.match(plan.changes.join("\n"), /\.codex\/config\.toml/);
  assert.equal((await change(kin, "gan", " khach-THU ")).status, 200);
  assert.ok(readFileSync(join(kin, ".codex", "config.toml"), "utf8").includes(JSON.stringify(MAIN)));
  await post("/api/attach", { path: folder, app: "codex", action: "gan" });
  assert.equal((await at("DuAn")).codex.mcp, "co");
  writeFileSync(yamlPath, before);
});

test("memory: the console confirms, keeps one side and searches", async () => {
  const db = openDb(join(home, "data", "aio.db"));
  const ai: Ctx = { db, now: Date.now, workspaces: [], client: { name: "codex-cli", maxLabel: "khach_hang", sessionId: null } };
  memoryRecord(ai, { kind: "su_that", body: "Máy in dùng khổ A4 <img src=x>" });
  recordPrompt(ai, { session_id: "s9", text: "câu đã gõ để thử xoá" });
  const talk: Ctx = { ...ai, client: { ...ai.client, sessionId: "s9" } };
  const said = memoryRecord(talk, { kind: "so_thich", body: "Lời đã chốt", quote: "câu đã gõ để thử xoá" }).memory;
  memoryRecord(ai, { kind: "so_thich", body: "AI đề nghị đổi", replaces: [said.id] });
  db.close();
  const review = await get("/api/memory/review");
  assert.equal(review.conflicts[0].against[0].quote, "câu đã gõ để thử xoá", "the side in use shows the words behind it");
  const item = review.candidates[0];
  assert.equal(item.said_by, "ai");
  const done = await post("/api/memory/decide", { id: item.id, expected_revision: item.revision, action: "xac_nhan", body: "Máy in dùng khổ A5" });
  assert.equal(done.memory.said_by, "anh");
  assert.equal((await send("POST", "/api/memory/decide", { body: { id: item.id, expected_revision: item.revision, action: "thu_hoi" } })).status, 409);
  assert.equal((await get(`/api/memory/search?q=${encodeURIComponent("may in")}`)).items[0].body, "Máy in dùng khổ A5");
});

test("log: events are filtered by app, and kept prompts can be deleted", async () => {
  const all = await get("/api/events");
  assert.ok(all.clients.includes("console") && all.clients.includes("codex-cli"));
  assert.ok((await get("/api/events?client=codex-cli")).events.every((e: any) => e.client === "codex-cli"));
  assert.equal(all.prompts.count, 1);
  assert.doesNotMatch(JSON.stringify(all.events), /câu đã gõ|khổ A/);
  assert.deepEqual(await post("/api/prompts/delete"), { deleted: 1 });
  const afterwards = await get("/api/events");
  assert.equal(afterwards.prompts.count, 0);
  assert.equal(afterwards.events[0].action, "xoa_cau_nhap");
});

test("backups are made, checked and listed; Markdown is exported", async () => {
  const auto = (await get("/api/backups")).backups;
  assert.equal(auto.length, 1);
  assert.equal(auto[0].ok, true);
  const initial = await get("/api/today");
  assert.ok(initial.lastBackup && !initial.backupLate);
  assert.equal(initial.calls.length, 4);
  assert.ok(initial.calls.every((row: { last: number }) => !row.last));
  const old = new Date(Date.now() - 25 * 3600_000);
  utimesSync(join(home, "data", "backups", auto[0].name), old, old);
  logCall(join(home, "data", "aio.db"), { client: "gemini", via: "http", tool: "http", ms: 1,
    ok: false, code: "HTTP_400_JSON", bytes_in: 1, bytes_out: 0 });
  const today = await get("/api/today");
  assert.equal(today.backupLate, true);
  assert.equal(today.calls.find((c: { client: string }) => c.client === "gemini").errors, 1);
  const made = await post("/api/backups");
  assert.equal(made.ok, true, made.why);
  const list = await get("/api/backups");
  assert.equal(list.backups.length, 2);
  assert.equal((await get("/api/today")).backupLate, false);
  assert.equal(list.backups[0].ok, true);
  const out = await post("/api/export");
  assert.ok(out.written > 0);
  assert.ok(existsSync(out.dir));
});

test("a second start reopens the first one and hands out no token", async (t: TestContext) => {
  const opened: string[] = [];
  const first = await quietly(() => startDashboard(home, { ...options, port: 0, open: true, openUrl: (u) => (opened.push(u), true) }));
  t.after(() => first.close());
  const again = await quietly(() => startDashboard(home, { ...options, port: first.port, open: true }));
  assert.equal(again.reused, true);
  assert.equal(again.url, null);
  assert.deepEqual(opened, [first.url, first.url]);

  const stranger = createServer((_, res) => res.end("hi"));
  await new Promise<void>((done) => stranger.listen(0, "127.0.0.1", done));
  t.after(() => stranger.close());
  const port = (stranger.address() as { port: number }).port;
  await assert.rejects(quietly(() => startDashboard(home, { ...options, port })), /đang bị chương trình khác dùng/);
  // Another AIO home on that port is not ours to reopen.
  await assert.rejects(quietly(() => startDashboard(join(root, "khac"), { ...options, port: first.port })), /đang bị chương trình khác dùng/);
});

test("it stops by itself when unused and removes the link file", async () => {
  const other = join(root, "idle");
  const idle = await quietly(() => startDashboard(other, { ...options, idleMs: 100 }));
  const origin = new URL(idle.url!).origin;
  assert.ok(existsSync(join(other, "data", "dashboard-secret-link.txt")));
  await new Promise((done) => setTimeout(done, 600));
  await assert.rejects(fetch(origin + "/api/ping"));
  assert.equal(existsSync(join(other, "data", "dashboard-secret-link.txt")), false);
});

test("folders: what looks like ERP, or holds customer data, can only be added as khach_hang", async () => {
  const list = await get("/api/folders");
  const parent = join(root, "cha");
  const holder = join(root, "kho");
  const own = join(root, "GWR-thu");
  const customer = join(holder, "khach", "hop-dong");
  const below = join(customer, "2026");
  for (const d of [join(parent, "BravoDemo"), below, own]) mkdirSync(d, { recursive: true });
  await post("/api/projects", { name: "Khách kín", label: "khach_hang", sources: [{ kind: "folder", path: customer }] });
  symlinkSync(own, join(root, "tai-lieu-tat"), "junction");
  const cases: [string, RegExp][] = [[own, /gwr/], [parent, /BravoDemo/], [holder, /chứa .*Khách kín/], [below, /nằm trong .*Khách kín/], [join(root, "tai-lieu-tat"), /gwr/]];
  for (const [duong_dan, why] of cases) {
    assert.equal((await get("/api/folders/check?" + new URLSearchParams({ path: duong_dan }))).customer, true);
    const r = await send("POST", "/api/folders", { body: { hash: list.hash, action: "them", ten: "moi", duong_dan, nhan: "noi_bo" } });
    assert.equal(r.status, 400, duong_dan);
    assert.match(r.body.error.message, why, duong_dan);
    assert.match(r.body.error.message, /Khách hàng/, duong_dan);
  }
  const added = await post("/api/folders", { hash: list.hash, action: "them", ten: "moi", duong_dan: holder, nhan: "khach_hang" });
  const down = { hash: added.hash, action: "sua", index: added.entries.length - 1, ten: "moi", duong_dan: holder, nhan: "noi_bo" };
  assert.equal((await send("POST", "/api/folders", { body: { ...down, ha_nhan: true } })).status, 400, "a confirmation does not lift the rule");
  await post("/api/folders", { hash: added.hash, action: "bo", index: down.index });
});

test("folders: a repeated name is refused even while the file is already broken, and checking writes nothing", async (t: TestContext) => {
  const good = readFileSync(yamlPath, "utf8");
  t.after(() => writeFileSync(yamlPath, good));
  writeFileSync(yamlPath, good + `- ten: mat\n  duong_dan: '${join(root, "da-xoa")}'\n  quyen: [doc]\n  nhan: noi_bo\n`);
  const seen: string[] = [];
  const watcher = watch(join(home, "config"), (_, name) => void seen.push(String(name)));
  t.after(() => watcher.close());
  const list = await get("/api/folders");
  await get("/api/attach");
  await new Promise((done) => setTimeout(done, 300));
  assert.deepEqual(seen.filter((n) => n.includes(".check-")), [], "reading creates no file in config");
  for (const ten of [list.entries[0].ten.toUpperCase(), "Mat"]) {
    const r = await send("POST", "/api/folders", { body: { hash: list.hash, action: "them", ten, duong_dan: folder, nhan: "noi_bo" } });
    assert.equal(r.status, 400, ten);
    assert.match(r.body.error.message, /trùng/);
  }
});

test("opening the browser counts only when the opener exits cleanly", async () => {
  const node = process.execPath;
  assert.equal(await runOpener(node, ["-e", "process.exit(0)"], 3000), true);
  assert.equal(await runOpener(node, ["-e", "process.exit(1)"], 3000), false);
  assert.equal(await runOpener(join(root, "khong-co.exe"), [], 3000), false);
  assert.equal(await runOpener(node, ["-e", "setTimeout(() => {}, 1500)"], 100), false, "still running is not proof");
});

test("asking to reopen does not keep an unused console alive", async () => {
  const idle = await quietly(() => startDashboard(join(root, "idle2"), { ...options, idleMs: 900 }));
  const origin = new URL(idle.url!).origin;
  await new Promise((done) => setTimeout(done, 600));
  await quietly(() => fetch(origin + "/api/reopen", { method: "POST", headers: { "x-aio": "1" } }));
  await new Promise((done) => setTimeout(done, 700));
  await assert.rejects(fetch(origin + "/api/ping"));
});
