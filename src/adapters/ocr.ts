// Text recognised in pictures: scanned PDF pages and photos. Tesseract runs on this machine, nothing
// is sent anywhere. What was recognised is kept, so a long scan is read over several calls.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../core/db.ts";

const CHILD = fileURLToPath(new URL("./ocr-child.ts", import.meta.url));
const TESSDATA = fileURLToPath(new URL("../../data/tessdata", import.meta.url));
/** `vie` is the small model of tessdata_fast: on scanned contracts as accurate as the large one, in half the time. */
const LANGUAGE_FILES = ["vie.traineddata", "osd.traineddata"];
/** No new page is started after this. Pages already started get GRACE_MS to finish. */
const SOFT_MS = 12_000;
const GRACE_MS = 10_000;
const MIN_MS = 3000;
const KEPT_FILES = 300;
/** Raised when recognising changes, so older results are not used. */
const VERSION = 1;

/** Kept text has no label of its own: files.ts refuses this name in every workspace. */
export const OCR_FILE = /^ocr_[0-9a-f]{64}\.json/i;

export interface Recognised {
  /** Text of each finished page; empty when there is nothing to read in it. */
  done: Map<number, string>;
  /** Pages there was no time for. Asking again continues with them. */
  pending: number[];
  failed: number[];
}
export type Recognise = (kind: "pdf" | "image", data: Buffer, pages: number[]) => Recognised;

function engine(): string | null {
  if (process.env.AIO_OCR === "off" || !LANGUAGE_FILES.every((f) => existsSync(join(TESSDATA, f)))) return null;
  const homes = [process.env.ProgramFiles, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs")];
  return homes.flatMap((h) => (h ? [join(h, "Tesseract-OCR", "tesseract.exe")] : [])).find((p) => existsSync(p)) ?? null;
}

/** Tesseract separates every block with blank lines and ends each page with a form feed. */
const tidy = (text: string): string => text.normalize("NFC").replaceAll("\f", "").split("\n").map((l) => l.trim()).filter(Boolean).join("\n");

function load(path: string): Record<string, string> {
  try {
    const kept = JSON.parse(readFileSync(path, "utf8")) as { v: number; pages: Record<string, string> };
    return kept.v === VERSION ? kept.pages : {};
  } catch {
    return {};
  }
}

/** Only saves work: whatever goes wrong here, the text is still returned. */
function save(dir: string, path: string, pages: Record<string, string>): void {
  try {
    mkdirSync(dir, { recursive: true });
    const tmp = `${path}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ v: VERSION, pages }));
    renameSync(tmp, path);
    const kept = readdirSync(dir).filter((n) => OCR_FILE.test(n));
    if (kept.length <= KEPT_FILES) return;
    const byAge = kept.map((n) => ({ n, at: statSync(join(dir, n)).mtimeMs })).sort((a, b) => a.at - b.at);
    for (const { n } of byAge.slice(0, kept.length - KEPT_FILES)) rmSync(join(dir, n), { force: true });
  } catch { /* read again next time */ }
}

/** Null when this machine cannot recognise text. `dir`: where results are kept, or null for nowhere. `left`: time the call still has. */
export function recogniser(dir: string | null, left: () => number): Recognise | null {
  const tesseract = engine();
  if (!tesseract) return null;
  return (kind, data, wanted) => {
    const path = dir && join(dir, `ocr_${sha256(data).replace(/^.*:/, "")}.json`);
    const pages = path ? load(path) : {};
    const todo = wanted.filter((n) => pages[n] === undefined);
    const failed: number[] = [];
    const time = Math.min(SOFT_MS + GRACE_MS, left());
    if (todo.length && time >= MIN_MS) {
      const job = { kind, pages: todo, softMs: Math.max(0, time - GRACE_MS), tesseract, tessdata: TESSDATA };
      const run = spawnSync(process.execPath, ["--max-old-space-size=768", "--disable-warning=ExperimentalWarning", CHILD, JSON.stringify(job)], {
        input: data, encoding: "utf8", timeout: time, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir(), OMP_THREAD_LIMIT: "1" },
      });
      for (const line of (run.stdout ?? "").split("\n")) {
        let page: { n?: number; text?: string; broken?: boolean };
        try {
          page = JSON.parse(line) as typeof page;
        } catch {
          continue; // the end of the output, or a line cut by the time limit
        }
        if (page.broken) failed.push(...todo);
        else if (page.n !== undefined && page.text === undefined) failed.push(page.n);
        else if (page.n !== undefined) pages[page.n] = tidy(page.text!);
      }
      // It died by itself: trying the same page again would end the same way.
      if (run.status !== 0 && !run.error && !failed.length && todo.every((n) => pages[n] === undefined)) failed.push(todo[0]!);
      if (path) save(dir!, path, pages);
    }
    const done = new Map(wanted.flatMap((n) => (pages[n] === undefined ? [] : [[n, pages[n]] as const])));
    return { done, failed, pending: wanted.filter((n) => !done.has(n) && !failed.includes(n)) };
  };
}
