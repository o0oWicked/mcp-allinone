/**
 * The console's web server: this machine only, one instance, gone after an idle hour.
 * A token made at each start reaches the browser in the URL fragment and is swapped for a session key,
 * which the page keeps and sends itself. No cookie: a browser sends one to every port on this address.
 */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { openDb, sha256 } from "../core/db.ts";
import { startUpkeep } from "../core/upkeep.ts";
import { AioError, type ErrorCode } from "../core/errors.ts";
import { ROUTES, type Console } from "./api.ts";
import { defaultEnv, type ClaudeRunner } from "./attach.ts";

export const DEFAULT_PORT = 47832;
const IDLE_MS = 3600_000;
const MAX_BODY = 64 * 1024;
const PAGE = join(import.meta.dirname, "page");
const FILES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html"], "/app.js": ["app.js", "text/javascript"], "/style.css": ["style.css", "text/css"],
};
const HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const OPEN_WAIT_MS = 3000;
const STATUS: Partial<Record<ErrorCode, number>> = { NOT_FOUND: 404, FORBIDDEN: 403, STALE_REVISION: 409 };

export interface Options {
  port?: number; open?: boolean;
  /** The rest exists so tests never reach the real browser, home folder or claude command. */
  idleMs?: number; userHome?: string; claude?: ClaudeRunner | null; openUrl?: (url: string) => boolean | Promise<boolean>;
}
export interface Dashboard { port: number; url: string | null; reused: boolean; close: () => Promise<void> }

/** True only when the program ends with code 0 in time: that it started says nothing about the page. */
export function runOpener(command: string, args: string[], waitMs: number): Promise<boolean> {
  return new Promise((done) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    const late = setTimeout(() => { child.unref(); done(false); }, waitMs);
    child.once("error", () => { clearTimeout(late); done(false); });
    child.once("exit", (code) => { clearTimeout(late); done(code === 0); });
  });
}

function openBrowser(url: string): Promise<boolean> {
  const [command, args] = process.platform === "win32"
    ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), ["url.dll,FileProtocolHandler", url]]
    : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  return runOpener(command as string, args as string[], OPEN_WAIT_MS);
}

const send = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
  res.writeHead(status, { ...HEADERS, "Content-Type": "application/json; charset=utf-8", ...extra });
  res.end(JSON.stringify(body));
};
const refuse = (res: ServerResponse, status: number, code: string, message: string) => send(res, status, { error: { code, message } });

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Read a moderately oversized body to its end: leaving it unread strands the kept-alive connection.
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * MAX_BODY) { req.destroy(); break; }
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  if (size > MAX_BODY) throw new AioError("TOO_LARGE", "Nội dung gửi lên quá lớn.");
  try {
    return size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  } catch {
    throw new AioError("INVALID", "Nội dung gửi lên không đọc được. Tải lại trang.");
  }
}

const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));

/** Asks an instance already on this port to open the page again, so no token is ever written down for it. */
async function reopenRunning(port: number, homeId: string): Promise<boolean> {
  const base = `http://127.0.0.1:${port}`;
  try {
    const ping = await (await fetch(`${base}/api/ping`, { signal: AbortSignal.timeout(2000) })).json() as { app?: string; home?: string };
    if (ping.app !== "aio-console" || ping.home !== homeId) return false;
    const r = await fetch(`${base}/api/reopen`, { method: "POST", headers: { "x-aio": "1" }, signal: AbortSignal.timeout(5000) });
    return r.ok;
  } catch {
    return false;
  }
}

export async function startDashboard(home: string, options: Options = {}): Promise<Dashboard> {
  const root = resolve(home);
  const wanted = options.port ?? DEFAULT_PORT;
  const homeId = sha256(root.toLowerCase()).slice(0, 16);
  const token = randomBytes(32).toString("base64url");
  const session = randomBytes(32).toString("base64url");
  const linkFile = join(root, "data", "dashboard-secret-link.txt"); // "secret" keeps AIO's own file tools off it
  const env = defaultEnv(join(root, "data", "attach-backup"));
  if (options.userHome !== undefined) env.userHome = options.userHome;
  if (options.claude !== undefined) env.claude = options.claude;

  let app: Console | undefined;
  let port = 0;
  let url = "";
  let idle: NodeJS.Timeout | undefined;
  let lastOpen = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const open = async () => {
    const opened = options.open !== false && await (options.openUrl ?? openBrowser)(url);
    if (opened) return;
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(linkFile, url + "\n", "utf8");
    console.error(`Không tự mở được trình duyệt. Mở file ${linkFile} rồi dán địa chỉ trong đó vào trình duyệt.`);
  };

  const server = createServer(async (req, res) => {
    try {
      const origin = `http://127.0.0.1:${port}`;
      // A page on another site can reach this port, but it cannot send this Host or Origin.
      if (req.headersDistinct.host?.length !== 1 || req.headers.host !== `127.0.0.1:${port}`
        || (req.headers.origin !== undefined && req.headers.origin !== origin))
        return refuse(res, 403, "FORBIDDEN", "Yêu cầu không đến từ trang điều khiển.");
      const { pathname, searchParams } = new URL(req.url ?? "/", origin);
      const route = `${req.method} ${pathname}`;

      const file = req.method === "GET" ? FILES[pathname] : undefined;
      if (file) {
        res.writeHead(200, { ...HEADERS, "Content-Type": `${file[1]}; charset=utf-8` });
        return void res.end(readFileSync(join(PAGE, file[0])));
      }
      if (route === "GET /api/ping") return send(res, 200, { app: "aio-console", home: homeId });
      // Only a same-origin page can add this header: a foreign one would need a CORS answer we never give.
      if ((req.method === "POST" || pathname.startsWith("/api/")) && req.headers["x-aio"] !== "1")
        return refuse(res, 403, "FORBIDDEN", "Yêu cầu không đến từ trang điều khiển.");
      if (route === "POST /api/reopen") {
        // Gives the caller nothing: it only opens a tab on the user's own screen. It does not count as use,
        // so calling it cannot keep the console alive.
        if (Date.now() - lastOpen > 3000) { lastOpen = Date.now(); await open(); }
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && (req.headers.origin !== origin || !req.headers["content-type"]?.startsWith("application/json")))
        return refuse(res, 403, "FORBIDDEN", "Yêu cầu không đến từ trang điều khiển.");
      if (route === "POST /api/session") {
        const given = (await readBody(req) as { token?: unknown }).token;
        if (typeof given !== "string" || !equal(given, token))
          return refuse(res, 401, "FORBIDDEN", "Mã mở trang không đúng hoặc đã cũ. Mở lại bằng AIO.cmd.");
        idle?.refresh();
        return send(res, 200, { ok: true, key: session });
      }
      const key = req.headers["x-aio-session"];
      if (typeof key !== "string" || !equal(key, session))
        return refuse(res, 401, "FORBIDDEN", "Phiên đã hết. Mở lại trang bằng AIO.cmd.");
      const handler = ROUTES[route];
      if (!handler) return refuse(res, 404, "NOT_FOUND", "Không có chức năng này.");
      idle?.refresh();
      const body = req.method === "POST" ? await readBody(req) : undefined;
      // Changes run one at a time, so two clicks cannot edit the same file at once.
      const run = async () => handler(app!, searchParams, body);
      const result = req.method === "POST" ? await (queue = queue.then(run, run)) : await run();
      send(res, 200, result);
    } catch (e) {
      if (res.headersSent) return void res.destroy();
      if (e instanceof AioError) return send(res, STATUS[e.code] ?? 400, { error: { code: e.code, message: e.message, detail: e.detail } });
      console.error("AIO console:", e instanceof Error ? e.message : e);
      refuse(res, 500, "INTERNAL", "AIO gặp lỗi khi làm việc này. Xem cửa sổ dòng lệnh để biết thêm.");
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  try {
    server.listen(wanted, "127.0.0.1");
    await once(server, "listening");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
    if (await reopenRunning(wanted, homeId)) {
      console.error("Trang điều khiển đang chạy sẵn. Đã mở lại trang.");
      return { port: wanted, url: null, reused: true, close: async () => {} };
    }
    throw new AioError("INVALID", `Cổng ${wanted} đang bị chương trình khác dùng. Tắt chương trình đó hoặc chọn cổng khác.`);
  }
  const address = server.address();
  port = typeof address === "object" && address ? address.port : wanted;
  url = `http://127.0.0.1:${port}/#t=${token}`;
  app = { home: root, db: openDb(join(root, "data", "aio.db")), now: Date.now, attach: env };
  const stop = startUpkeep(app.db);

  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((done) => {
    clearTimeout(idle);
    stop();
    server.close(() => {
      app!.db.close();
      rmSync(linkFile, { force: true });
      done();
    });
    server.closeAllConnections();
  });
  idle = setTimeout(() => void close(), options.idleMs ?? IDLE_MS);
  process.once("SIGINT", () => void close());

  console.error(`Trang điều khiển AIO đang chạy ở http://127.0.0.1:${port} (tự tắt sau một giờ không dùng).`);
  await open();
  return { port, url, reused: false, close };
}
