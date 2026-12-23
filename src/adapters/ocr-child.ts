// Turns pages of one PDF, or one picture, into text with Tesseract, in its own process: a hostile
// file can hang or crash only this one. stdin: the bytes. stdout: one line of JSON per finished page,
// so what is done survives when the parent has to stop this process.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism, constants, setPriority } from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { createCanvas, loadImage, type SKRSContext2D } from "@napi-rs/canvas";

interface Job { kind: "pdf" | "image"; pages: number[]; softMs: number; tesseract: string; tessdata: string }
const job = JSON.parse(process.argv[2]!) as Job;

const started = Date.now();
const MAX_RSS = 1536 * 1024 * 1024;
/** 200 dpi for A4. Tesseract reads small print badly below that and gains little above it. */
const LONG_SIDE = 2400;
const MAX_ZOOM = 4;
const AT_ONCE = Math.min(8, Math.max(1, Math.floor(availableParallelism() / 2)));

new Worker(`setInterval(() => { if (process.memoryUsage.rss() > ${MAX_RSS}) process.kill(process.pid, "SIGKILL"); }, 50);`, { eval: true }).unref();
console.log = console.info = console.warn = console.error;
try {
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL); // inherited by Tesseract; the machine stays usable
} catch { /* only a courtesy */ }

const say = (line: object): void => void process.stdout.write(`${JSON.stringify(line)}\n`);

/** Grey picture in the plainest format there is, so nothing has to be compressed and unpacked again. */
function grey(ctx: SKRSContext2D, width: number, height: number): Buffer {
  const { data } = ctx.getImageData(0, 0, width, height);
  const head = Buffer.from(`P5\n${width} ${height}\n255\n`, "latin1");
  const out = Buffer.allocUnsafe(head.length + width * height);
  head.copy(out);
  for (let i = 0, at = head.length; i < data.length; i += 4) out[at++] = (data[i]! * 77 + data[i + 1]! * 151 + data[i + 2]! * 28) >> 8;
  return out;
}

const zoom = (width: number, height: number): number => Math.min(MAX_ZOOM, LONG_SIDE / Math.max(width, height, 1));

/** `--psm 1` also finds out which way up the page is. When it cannot tell, the page is read as it is. */
function recognise(image: Buffer): Promise<string> {
  return new Promise((done, fail) => {
    const run = spawn(job.tesseract, ["stdin", "stdout", "--tessdata-dir", job.tessdata, "-l", "vie", "--psm", "1", "--dpi", "200"],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: 20_000, killSignal: "SIGKILL" });
    const out: Buffer[] = [];
    run.stdout.on("data", (b: Buffer) => out.push(b));
    run.stdin.on("error", () => {}); // it ended early; the exit code says why
    run.on("error", fail);
    run.on("close", (code) => (code === 0 ? done(Buffer.concat(out).toString("utf8")) : fail(new Error(`tesseract ${code}`))));
    run.stdin.end(image);
  });
}

async function pictures(): Promise<(page: number) => Promise<Buffer>> {
  const data = readFileSync(0);
  const paper = (width: number, height: number) => {
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    return { canvas, ctx };
  };
  if (job.kind === "image") {
    const image = await loadImage(data);
    const scale = zoom(image.width, image.height);
    const [width, height] = [Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale))];
    const { ctx } = paper(width, height);
    ctx.drawImage(image, 0, 0, width, height);
    return async () => grey(ctx, width, height);
  }
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const bundled = (name: string) => fileURLToPath(new URL(name, import.meta.resolve("pdfjs-dist/package.json"))).replaceAll("\\", "/");
  const doc = await getDocument({
    data: new Uint8Array(data), verbosity: 0,
    cMapUrl: bundled("cmaps/"), cMapPacked: true, standardFontDataUrl: bundled("standard_fonts/"), wasmUrl: bundled("wasm/"),
    disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, enableXfa: false,
    disableAutoFetch: true, disableStream: true, maxImageSize: 64 * 1024 * 1024,
  }).promise;
  return async (n) => {
    const page = await doc.getPage(n);
    const plain = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: zoom(plain.width, plain.height) });
    const [width, height] = [Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height))];
    const { canvas, ctx } = paper(width, height);
    await page.render({ canvas: canvas as never, canvasContext: ctx as never, viewport }).promise;
    page.cleanup();
    return grey(ctx, width, height);
  };
}

try {
  const picture = await pictures();
  const queue = [...job.pages];
  // Drawing is one at a time on this thread; Tesseract runs beside it.
  let drawing: Promise<unknown> = Promise.resolve();
  let first = true;
  const worker = async (): Promise<void> => {
    while (queue.length && (first || Date.now() - started < job.softMs)) {
      first = false;
      const n = queue.shift()!;
      try {
        const image = drawing.then(() => picture(n));
        drawing = image.catch(() => {});
        say({ n, text: await recognise(await image) });
      } catch {
        say({ n, failed: true });
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
} catch {
  say({ broken: true });
}
process.stdout.write("", () => process.exit(0));
