/**
 * How far each client may read: config/clients.yaml, set by the user on the console.
 * Anything doubtful means the lower ceiling.
 */
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMap, parse, parseDocument } from "yaml";
import { AioError } from "./errors.ts";
import { replaceFile } from "./replace.ts";
import { LABELS, type Label } from "./types.ts";

const DEFAULT: Label = "noi_bo";
/** What the console offers. A lower label written by hand is honoured too. */
export const CEILINGS = ["noi_bo", "khach_hang"] as const;
export type Ceiling = (typeof CEILINGS)[number];
const HEADER = " Mỗi ứng dụng được đọc tới mức nào. Đổi trên trang điều khiển.";

/** Apps that come in through the shared web address, with what they call themselves. */
export const REMOTE = { chatgpt: /openai|chatgpt/i, gemini: /gemini|google/i } as const;
export type Remote = keyof typeof REMOTE;
export const UNKNOWN = "ung-dung-khac";
/** The name is a claim by the app. One that is not recognised gets the lower ceiling, never another app's. */
export function remoteName(agent = ""): string {
  const names = (Object.keys(REMOTE) as Remote[]).filter(name => REMOTE[name].test(agent));
  return names.length === 1 ? names[0]! : UNKNOWN;
}

export interface CeilingState { label: Label; file: string; broken: string | null }

const fileOf = (home: string) => join(home, "config", "clients.yaml");

export function readCeiling(home: string, name: string): CeilingState {
  const file = fileOf(home);
  const state = (label: Label, broken: string | null = null): CeilingState => ({ label, file, broken });
  const bad = () => state(DEFAULT, `File ${file} đang hỏng nên đang dùng mức Nội bộ. Chọn lại ở đây để ghi lại file.`);
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? state(DEFAULT) : bad();
  }
  let doc: unknown;
  try { doc = parse(text); } catch { return bad(); }
  if (doc === null || doc === undefined) return state(DEFAULT);
  if (typeof doc !== "object" || Array.isArray(doc)) return bad();
  if (!Object.hasOwn(doc, name)) return state(DEFAULT);
  const value = (doc as Record<string, unknown>)[name];
  return LABELS.includes(value as Label) ? state(value as Label) : bad();
}

export const clientCeiling = (home: string, name: string): Label => readCeiling(home, name).label;

/** Keeps the comments and the other entries. The previous file is kept under data/settings-backup. */
export function setClientCeiling(home: string, name: string, label: Ceiling, now: number): void {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(name) || !CEILINGS.includes(label))
    throw new AioError("INVALID", `Chọn một trong hai mức: ${CEILINGS.join(" hoặc ")}.`);
  const file = fileOf(home);
  const old = existsSync(file) ? readFileSync(file, "utf8") : "";
  let doc = parseDocument(old);
  // A file that cannot be read as a list of names is replaced; the backup still has it.
  if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) doc = parseDocument("");
  if (doc.contents === null) {
    doc.contents = doc.createNode({}) as unknown as typeof doc.contents;
    doc.commentBefore ??= HEADER;
  }
  doc.set(name, label);
  const next = doc.toString({ lineWidth: 0 });
  if (parse(next)?.[name] !== label) throw new AioError("INVALID", `Không ghi được ${file}. Mở file và sửa tay.`);

  if (existsSync(file)) {
    const stamp = new Date(now + 7 * 3600_000).toISOString().replace(/[-:]/g, "").slice(0, 15);
    const keep = join(home, "data", "settings-backup", `clients-${stamp}-${randomBytes(3).toString("hex")}.yaml`);
    mkdirSync(dirname(keep), { recursive: true });
    copyFileSync(file, keep);
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, next, "utf8");
  replaceFile(tmp, file);
}
