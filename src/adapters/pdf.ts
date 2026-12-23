// Text layer of a PDF, parsed by pdf-child.ts in a separate process with a time and memory cap.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AioError } from "../core/errors.ts";
import type { Recognise } from "./ocr.ts";
import type { Extracted } from "./office.ts";

export const PDF_TIMEOUT_MS = 15_000;
const CHILD = fileURLToPath(new URL("./pdf-child.ts", import.meta.url));

type ChildResult =
  | { ok: true; total: number; pages: string[]; stopped?: "chars" | "time" | "pages"; partial?: number }
  | { ok: false; error: string };

const STOPPED = { chars: "quá nhiều chữ (hơn 2 triệu ký tự)", time: "hết thời gian đọc", pages: "quá dài (hơn 1000 trang)" };

const list = (pages: number[]): string => `${pages.slice(0, 20).join(", ")}${pages.length > 20 ? "..." : ""}`;

function parse(stdout: string): ChildResult | null {
  try {
    return JSON.parse(stdout.trimEnd().split("\n").at(-1)!) as ChildResult;
  } catch {
    return null;
  }
}

/** `softMs`: when the child stops starting new pages, so that a slow file gives its first pages, not nothing. */
export function readPdf(data: Buffer, path: string, timeoutMs = PDF_TIMEOUT_MS, softMs = Math.round(timeoutMs * 0.8), recognise: Recognise | null = null): Extracted {
  const run = spawnSync(process.execPath, ["--max-old-space-size=512", "--disable-warning=ExperimentalWarning", CHILD, String(softMs)], {
    input: data, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    // The child parses untrusted bytes: it gets none of this process's environment.
    env: { SystemRoot: process.env.SystemRoot },
  });
  if ((run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
    throw new AioError("TOO_LARGE", `Không đọc được "${path}": xử lý PDF quá ${Math.round(timeoutMs / 1000)} giây. Tách file nhỏ hơn.`);
  const result = parse(run.stdout ?? "");
  if (!result)
    throw new AioError("INVALID", `Không đọc được "${path}": bộ đọc PDF dừng giữa chừng (file hỏng hoặc cần quá nhiều bộ nhớ).`);
  if (!result.ok) {
    const why = result.error === "PasswordException" ? "file được đặt mật khẩu. Bỏ mật khẩu rồi lưu lại" : "PDF hỏng hoặc không đúng cấu trúc";
    throw new AioError("INVALID", `Không đọc được "${path}": ${why}.`);
  }

  let pages = result.pages.map((p) => p.normalize("NFC").replace(/[ \t]+$/gm, "").trim());
  let blank = pages.flatMap((p, i) => (p || i + 1 === result.partial ? [] : [i + 1]));
  const notes: string[] = [];
  const total = pages.length;
  const seen = blank.length && recognise ? recognise("pdf", data, blank) : null;
  if (seen) {
    pages = pages.map((p, i) => seen.done.get(i + 1) ?? p);
    // The text ends before the first page still waiting, so line numbers stay the same next time.
    const waiting = seen.pending[0];
    if (waiting !== undefined) pages = pages.slice(0, waiting - 1);
    const read = [...seen.done.keys()].filter((n) => n <= pages.length);
    if (read.length) notes.push(`${read.length} trang quét được nhận chữ từ ảnh: có thể sai dấu, sai số, lệch bảng; đối chiếu bản gốc trước khi dùng số liệu`);
    const empty = read.filter((n) => !pages[n - 1]);
    if (empty.length) notes.push(`trang ${list(empty)} không nhận ra chữ nào`);
    if (waiting !== undefined) notes.push(`mới nhận chữ tới trang ${waiting - 1}/${total}. Gọi lại từ next_line để đọc tiếp`);
    blank = seen.failed.filter((n) => n <= pages.length);
  }
  let cut = 0;
  // Only a file read to its end can be called a scan.
  const scan = total > 0 && total === result.total && !seen && blank.length === total;
  if (scan) {
    notes.push("không có lớp chữ: đây là bản quét (scan) hoặc ảnh, chưa đọc được");
    cut += blank.length;
  } else {
    if (!seen || seen.done.size < total) notes.push("chỉ lấy lớp chữ: không có hình, chữ trong hình, chú thích, giá trị ô biểu mẫu; bảng và nhiều cột có thể lệch thứ tự");
    if (blank.length) {
      notes.push(`trang ${list(blank)} không có lớp chữ (có thể là ảnh quét)${seen ? " và nhận chữ bị lỗi" : ""}`);
      cut += blank.length;
    }
  }
  if (result.stopped) {
    const lost = [
      result.partial && `trang ${result.partial} bị cắt dở`,
      total < result.total && `chỉ lấy ${total}/${result.total} trang đầu`,
    ].filter(Boolean);
    notes.push(`${STOPPED[result.stopped]}: ${lost.join(", ")}. Cần phần còn lại thì tách file nhỏ hơn`);
    cut += result.total - total + (result.partial ? 1 : 0);
  }
  cut += total - pages.length;
  const text = scan ? "" : pages.map((p, i) => `--- trang ${i + 1}${seen?.done.has(i + 1) ? " (nhận chữ từ ảnh)" : ""} ---\n${p ? `${p}\n` : ""}`).join("");
  return { kind: "pdf", text, notes, cut, work: data.length, ...(pages.length < total ? { more: true } : {}) };
}
