import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DAY, vnDay } from "./time.ts";

export type Via = "stdio" | "http";
export interface CallEntry {
  client: string; via: Via; tool: string; ms: number; ok: boolean; code?: string; bytes_in: number; bytes_out: number;
}

const clients = ["claude-code", "codex-cli", "chatgpt", "gemini", "ung-dung-khac"];
const count = (n: number) => Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;

/** Only operational fields. Never spread a request or an exception into this record. */
export function logCall(dbPath: string | null, entry: CallEntry): void {
  if (!dbPath) return;
  try {
    const dir = join(dirname(dbPath), "calls");
    mkdirSync(dir, { recursive: true });
    const at = Date.now(), file = join(dir, vnDay(at) + ".jsonl");
    if (!lstatSync(dir).isDirectory()) return;
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink > 1)) return;
    const row = {
      at, client: clients.includes(entry.client) ? entry.client : "ung-dung-khac",
      via: entry.via === "http" ? "http" : "stdio",
      tool: /^[a-z][a-z0-9_]{0,63}$/.test(entry.tool) ? entry.tool : "unknown",
      ms: Number.isFinite(entry.ms) ? Math.max(0, entry.ms) : 0, ok: entry.ok === true,
      code: entry.code && /^[A-Z][A-Z_0-9]{0,47}$/.test(entry.code) ? entry.code : undefined,
      bytes_in: count(entry.bytes_in), bytes_out: count(entry.bytes_out),
    };
    appendFileSync(file, JSON.stringify(row) + "\n");
  } catch { /* A full disk must not change the tool result. */ }
}

export const callFile = /^\d{4}-\d\d-\d\d\.jsonl$/;

export function callSummary(dbPath: string | null, now = Date.now()) {
  const rows = clients.map(client => ({ client, last: 0, calls: 0, errors: 0, slow: 0 }));
  const since = now - DAY;
  try {
    const dir = dbPath && join(dirname(dbPath), "calls");
    if (dir && lstatSync(dir).isDirectory()) {
      for (const name of readdirSync(dir).filter(n => callFile.test(n)).sort().reverse()) {
        if (name < vnDay(since) && rows.every(r => r.last)) break;
        const file = join(dir, name);
        try {
          if (!lstatSync(file).isFile()) continue;
          for (const line of readFileSync(file, "utf8").split("\n")) {
            if (!line) continue;
            try {
              const e = JSON.parse(line);
              const row = rows.find(r => r.client === e.client);
              if (!row || !Number.isFinite(e.at) || e.at > now || typeof e.ok !== "boolean") continue;
              row.last = Math.max(row.last, e.at);
              if (e.at < since) continue;
              row.calls++;
              if (!e.ok) row.errors++;
              if (e.ms > 2000) row.slow++;
            } catch { /* An append can still be in progress. */ }
          }
        } catch { /* Rotated or unreadable. */ }
      }
    }
  } catch { /* No log yet. */ }
  return rows.filter(r => r.last || r.client !== "ung-dung-khac");
}
