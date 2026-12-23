import { timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";
import { once } from "node:events";
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { JWTVerifyGetKey } from "jose";
import { loadSetup } from "../core/cards.ts";
import { clientCeiling, remoteName, UNKNOWN } from "../core/clients.ts";
import { openDb, sha256 } from "../core/db.ts";
import { AioError } from "../core/errors.ts";
import type { Ctx } from "../core/types.ts";

const MAX_BYTES = 4 * 1024 * 1024;

async function authenticator(keys?: JWTVerifyGetKey) {
  const { AIO_HTTP_TOKEN: token, AIO_ACCESS_TEAM: team, AIO_ACCESS_AUD: audience, AIO_ACCESS_EMAIL: email } = process.env;
  if (token && !team && !audience && !email && token.length >= 32 && !/\s/.test(token)) {
    const expected = Buffer.from(sha256("Bearer " + token));
    return async (ctx: Ctx, req: IncomingMessage) =>
      req.headersDistinct.authorization?.length === 1 &&
      timingSafeEqual(expected, Buffer.from(sha256(req.headers.authorization ?? "")));
  }
  if (!token && team && audience?.trim() && email?.trim() &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.cloudflareaccess\.com)?$/.test(team)) {
    const { createRemoteJWKSet, jwtVerify } = await import("jose");
    const issuer = "https://" + (team.includes(".") ? team : team + ".cloudflareaccess.com");
    const jwks = keys ?? createRemoteJWKSet(new URL(issuer + "/cdn-cgi/access/certs"));
    return async (ctx: Ctx, req: IncomingMessage) => {
      const assertion = req.headersDistinct["cf-access-jwt-assertion"];
      if (assertion?.length !== 1) return false;
      try {
        const { payload } = await jwtVerify(assertion[0]!, jwks, {
          algorithms: ["RS256"], issuer, audience, requiredClaims: ["exp"], currentDate: new Date(ctx.now()),
        });
        return payload.email === email;
      } catch { return false; }
    };
  }
  throw new AioError("INVALID", "Chọn đúng một cách xác thực. Đặt AIO_HTTP_TOKEN dài ít nhất 32 ký tự hoặc đủ AIO_ACCESS_TEAM, AIO_ACCESS_AUD và AIO_ACCESS_EMAIL.");
}

function localRequest(req: IncomingMessage) {
  const host = req.headers.host;
  const port = req.socket.localPort;
  return req.headersDistinct.host?.length === 1 &&
    (host === "127.0.0.1:" + port || host === "localhost:" + port) &&
    (req.headers.origin === undefined || req.headers.origin === "http://" + host);
}

function reject(res: ServerResponse, status: number) {
  res.writeHead(status, { "Content-Type": "text/plain", Connection: "close" });
  res.end();
}

async function serve(base: Ctx, home: string, req: IncomingMessage, res: ServerResponse) {
  if (req.url !== "/mcp") return reject(res, 404);
  if (req.method !== "POST") return reject(res, 405);
  const chunks: Buffer[] = [];
  let size = 0;
  // Read a moderately oversized body to its end: closing early resets the connection before the 413 arrives.
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4 * MAX_BYTES) return void req.destroy();
    if (size <= MAX_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BYTES) return reject(res, 413);
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return reject(res, 400); }
  const { createServer, internalError } = await import("./tools.ts");
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  // Folders, rights and how far this client may read can change on the console between two requests.
  const name = remoteName(req.headers["user-agent"]);
  if (name === UNKNOWN) console.error("AIO HTTP: ứng dụng chưa nhận ra", JSON.stringify((req.headers["user-agent"] ?? "").slice(0, 80)));
  const ctx = { ...base, client: { ...base.client, name, maxLabel: clientCeiling(home, name) } };
  const server = createServer(ctx, () => loadSetup(home));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once("close", () => { void server.close().catch(internalError); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

export async function startHttp(path: string, keys?: JWTVerifyGetKey) {
  const authorized = await authenticator(keys);
  const viaAccess = !process.env.AIO_HTTP_TOKEN;
  const port = process.env.AIO_HTTP_PORT ?? "47831";
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535)
    throw new AioError("INVALID", "Kiểm tra lại AIO_HTTP_PORT.");
  const { internalError } = await import("./tools.ts");
  const home = dirname(dirname(path));
  const ctx: Ctx = {
    db: openDb(path), now: Date.now, workspaces: [],
    client: { name: UNKNOWN, sessionId: null, maxLabel: "noi_bo" },
  };
  let denied = 0;
  const server = httpServer(async (req, res) => {
    try {
      // Behind a tunnel Host and Origin are the public ones. There the signed Access token is the proof,
      // and no web page can add it to a request aimed at this port.
      if (!(viaAccess || localRequest(req)) || !(await authorized(ctx, req))) {
        console.error("AIO HTTP 401", ++denied);
        return reject(res, 401);
      }
      await serve(ctx, home, req, res);
    } catch (error) {
      internalError(error);
      if (!res.headersSent) reject(res, 500);
      else res.destroy();
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 64;
  server.once("close", () => ctx.db.close());
  server.listen(Number(port), "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address && typeof address !== "string") console.error(`AIO http://127.0.0.1:${address.port}/mcp`);
  return server;
}
