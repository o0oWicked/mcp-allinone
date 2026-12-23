// Parses one PDF in its own process, so a hostile file can hang or crash only this one.
// stdin: the bytes of the file. stdout: one line of JSON (see ChildResult in pdf.ts).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const MAX_PAGES = 1000;
const MAX_CHARS = 2_000_000;
// Stop between pages and return what there is, before the parent kills. The parent says when.
const SOFT_MS = Number(process.argv[2] ?? 12_000);
const MAX_RSS = 768 * 1024 * 1024;

// The heap flag does not cover binary buffers. A separate thread keeps watching while parsing is busy.
new Worker(`setInterval(() => { if (process.memoryUsage.rss() > ${MAX_RSS}) process.kill(process.pid, "SIGKILL"); }, 50);`, { eval: true }).unref();

// Anything the library prints would break the JSON on stdout.
console.log = console.info = console.warn = console.error;

interface Parsed {
  total: number;
  pages: string[];
  /** Why reading ended before the end of the text. */
  stopped?: "chars" | "time" | "pages";
  /** The page of which only the beginning is in `pages`. */
  partial?: number;
}

async function parse(data: Buffer): Promise<Parsed> {
  const started = Date.now();
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // Character maps and standard fonts come from the installed package, never from the network.
  const bundled = (name: string) => fileURLToPath(new URL(name, import.meta.resolve("pdfjs-dist/package.json"))).replaceAll("\\", "/");
  const options = {
    data: new Uint8Array(data), verbosity: 0,
    cMapUrl: bundled("cmaps/"), cMapPacked: true, standardFontDataUrl: bundled("standard_fonts/"),
    disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, useWasm: false, enableXfa: false,
    disableAutoFetch: true, disableStream: true, maxImageSize: 0,
    isEvalSupported: false, // gone from current pdfjs; kept so an older install is safe too
  };
  const doc = await getDocument(options).promise;
  const pages: string[] = [];
  let chars = 0;
  let stopped: Parsed["stopped"];
  let partial: number | undefined;
  for (let n = 1; n <= doc.numPages; n++) {
    // The first page is always tried; after that, a limit ends the reading between pages.
    stopped = n > MAX_PAGES ? "pages" : chars >= MAX_CHARS ? "chars" : n > 1 && Date.now() - started >= SOFT_MS ? "time" : undefined;
    if (stopped) break;
    const page = await doc.getPage(n);
    let text = "";
    for (const item of (await page.getTextContent()).items) if ("str" in item) text += item.str + (item.hasEOL ? "\n" : "");
    if (text.length > MAX_CHARS - chars) {
      text = text.slice(0, MAX_CHARS - chars);
      partial = n;
      stopped = "chars";
    }
    chars += text.length;
    pages.push(text);
    page.cleanup();
  }
  return { total: doc.numPages, pages, stopped, partial };
}

let result: object;
try {
  result = { ok: true, ...(await parse(readFileSync(0))) };
} catch (e) {
  result = { ok: false, error: (e as Error).name };
}
process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
