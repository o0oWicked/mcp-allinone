import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadSetup } from "../core/cards.ts";
import type { Ctx } from "../core/types.ts";
import { startUpkeep } from "../core/upkeep.ts";
import { createServer } from "./tools.ts";

export async function startStdio(ctx: Ctx, home: string) {
  const server = createServer(ctx, () => loadSetup(home), "stdio");
  const stop = startUpkeep(ctx.db);
  server.onclose = () => { stop(); ctx.db.close(); };
  await server.connect(new StdioServerTransport());
}
