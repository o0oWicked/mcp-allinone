import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { AioError } from "./errors.ts";
import { PACKS, type Pack } from "./types.ts";

const line = z.string().trim().min(1).regex(/^[^\r\n\u0085\u2028\u2029]+$/u);
const list = z.array(line).min(1);
const schema = z.strictObject({
  ma: z.enum(PACKS), ten: line, nguon: list, nho_rieng: list, kiem: list, giong: list,
  nhan_viec: z.array(line).default([]),
});
export type PackInfo = z.infer<typeof schema>;

export function loadPack(dir: string, name: string): PackInfo {
  const file = join(dir, name, "pack.yaml");
  try {
    const pack = schema.parse(parse(readFileSync(file, "utf8")));
    if (pack.ma === name) return pack;
  } catch { /* Report the file, never the contents of a broken setting. */ }
  throw new AioError("INVALID", `Hãy kiểm tra mã gói và các trường trong ${file}.`);
}

export function loadPacks(dir: string): PackInfo[] {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
  } catch {
    throw new AioError("INVALID", `Hãy kiểm tra thư mục gói nghề ${dir}.`);
  }
  return names.sort().map(name => loadPack(dir, name));
}

export function packsDir() {
  const home = process.env.AIO_HOME;
  return home && existsSync(join(home, "packs")) ? join(home, "packs") : join(import.meta.dirname, "../../packs");
}

export function workChecks(packs: Pack[]) {
  const dir = packsDir();
  const lines: string[] = [];
  for (const ma of packs) {
    try {
      const pack = loadPack(dir, ma);
      for (const check of pack.kiem) lines.push(`Kiểm trước khi giao (${pack.ten}) · ${check}`);
    } catch (e) {
      if (!(e instanceof AioError)) throw e;
      lines.push(`Không đọc được gói nghề. Hãy kiểm tra packs/${ma}/pack.yaml.`);
    }
  }
  return lines;
}
