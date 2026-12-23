// Finds the document inside the bytes: a zip that holds one, or a file whose name says something else.
import { AioError } from "../core/errors.ts";
import { type Check, openZip } from "./office.ts";

const MAX_DEPTH = 4;
const MAX_LISTED = 1000;

export interface Found {
  /** Name with the extension the bytes deserve. */
  name: string;
  data: Buffer;
  notes: string[];
  /** Set for a zip with several files and none chosen: their names, one per line. */
  listing?: string;
}

const extension = (path: string): string => /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
const isZip = (data: Buffer): boolean => data.length >= 4 && data.readUInt32LE(0) === 0x04034b50;

/** What the first bytes say, for the formats whose names get mixed up. */
function trueExtension(data: Buffer): string | null {
  if (data.toString("latin1", 0, 5) === "%PDF-") return "pdf";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpg";
  if (data.toString("latin1", 0, 4) === "\x89PNG") return "png";
  return null;
}
/** Only these are corrected. Any other name with, say, PDF bytes in it is left as it is. */
const MIXED_UP = new Set(["pdf", "jpg", "jpeg", "png", "webp", "bmp", "zip", "xls", "doc", "docx", "xlsx", "docm", "xlsm"]);
const PACKAGES: [string, string][] = [["word/document.xml", "docx"], ["xl/workbook.xml", "xlsx"], ["ppt/presentation.xml", "pptx"]];
const OFFICE = new Set(["docx", "docm", "xlsx", "xlsm", "pptx"]);

/**
 * `refused` says whether the user keeps a member of the zip out of reach. `member` is a name from a
 * listing given earlier. A zip holding a single file is opened without asking.
 */
export function openContainer(path: string, data: Buffer, member: string | undefined, check: Check, refused: (member: string) => boolean): Found {
  let name = path;
  const notes: string[] = [];
  let wanted = member;
  for (let depth = 0; ; depth++) {
    const ext = extension(name);
    if (!MIXED_UP.has(ext)) break;
    const truth = trueExtension(data);
    if (truth && truth !== ext && !(truth === "jpg" && ext === "jpeg")) {
      notes.push(`đuôi .${ext} nhưng bên trong là ${truth.toUpperCase()}, đã đọc theo nội dung thật`);
      name += `.${truth}`;
      break;
    }
    // A package that already has an Office name goes to its reader, which explains what is wrong with it.
    if (!isZip(data) || (OFFICE.has(ext) && wanted === undefined)) break;
    const zip = openZip(data, path, check);
    const office = PACKAGES.find(([part]) => zip.names.includes(part));
    if (office && wanted === undefined) {
      notes.push(`đuôi .${ext} nhưng bên trong là .${office[1]}, đã đọc theo nội dung thật`);
      name += `.${office[1]}`;
      break;
    }
    if (depth === MAX_DEPTH) throw new AioError("INVALID", `Không đọc được "${path}": gói nén lồng nhau quá ${MAX_DEPTH} lớp. Giải nén rồi đọc.`);
    const files = zip.names.filter((n) => !/[\\/]$/.test(n) && !n.startsWith("__MACOSX/"));
    const open = files.filter((n) => !refused(n));
    if (files.length > open.length) notes.push(`${files.length - open.length} tệp trong gói thuộc nhóm bí mật hoặc đã giấu, không liệt kê`);
    if (ext !== "zip" && depth === 0) notes.push(`đuôi .${ext} nhưng bên trong là gói nén ZIP`);
    const chosen = wanted ?? (files.length === 1 ? open[0] : undefined);
    if (chosen === undefined) {
      const shown = open.slice(0, MAX_LISTED);
      if (open.length > shown.length) notes.push(`gói có ${open.length} tệp, chỉ liệt kê ${MAX_LISTED} tệp đầu`);
      notes.push("đây là danh sách tệp trong gói nén; muốn đọc tệp nào thì gọi lại với member là đúng tên đó");
      return { name, data, notes, listing: shown.map((n) => `${n.replace(/[\r\n]/g, " ")}\n`).join("") };
    }
    const bytes = open.includes(chosen) ? zip.read(chosen) : null;
    if (!bytes) throw new AioError("NOT_FOUND", `Trong "${path}" không có tệp "${chosen}". Đọc gói không kèm member để xem danh sách.`);
    if (wanted === undefined) notes.push(`đọc tệp duy nhất trong gói nén: ${chosen}`);
    [name, data, wanted] = [chosen, bytes, undefined];
  }
  if (wanted !== undefined) throw new AioError("INVALID", `"${path}" không phải gói nén ZIP nên không có member.`);
  return { name, data, notes };
}
