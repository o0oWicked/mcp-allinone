import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadSetup } from "../core/cards.ts";
import type { Ctx } from "../core/types.ts";
import { createServer } from "./tools.ts";

export async function startStdio(ctx: Ctx, home: string) {
  const server = createServer(ctx, () => loadSetup(home));
  server.onclose = () => ctx.db.close();
  await server.connect(new StdioServerTransport());
}
