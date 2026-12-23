/**
 * The map of the folders: config/ban-do.yaml. Each card says what one path is for and how it may be
 * changed. A map explains and narrows; it never grants a right. Rights, the read-only lock and hidden
 * names are in workspaces.yaml, so a broken map can only close things.
 */
import { readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { compartmentState, loadWorkspaces } from "./config.ts";
import { AioError } from "./errors.ts";
import { canSee } from "./label.ts";
import { fold } from "./text.ts";
import { PACKS, PLACE_ROLES, RIGHTS, WRITE_MODES, type Card, type Ctx, type FolderMap, type Workspace } from "./types.ts";

const line = z.string().trim().min(1).max(500).regex(/^[^\r\n\u0085\u2028\u2029]+$/u);
const words = z.array(line).max(30);
const cardSchema = z.strictObject({
  vai_tro: z.enum(PLACE_ROLES), sua: z.enum(WRITE_MODES), chua: line, dung_khi: line.optional(), loi_di: line.optional(),
  doc_truoc: words.optional(), xong_chay: words.optional(), skill: words.optional(),
});
const mapSchema = z.strictObject({
  ten: line.optional(), chua: line.optional(), dung_khi: line.optional(), phan_hanh: z.array(z.enum(PACKS)).optional(),
  skill: words.default([]), dat_ten: line.optional(), doc_truoc: words.default([]), quyen_de_xuat: z.array(z.enum(RIGHTS)).optional(),
  phai_hoi: line.optional(), vai: line.optional(), chi_nguoi_dung: words.default([]), lenh: z.record(line, line).default({}),
  ngan: z.record(line, cardSchema).default({}),
});

const partsOf = (path: string): string[] => path.split(/[\\/]+/).filter((s) => s && s !== ".");

function readMap(raw: unknown): FolderMap {
  const parsed = mapSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`${issue.path.join(".") || "nội dung"} không hợp lệ`);
  }
  const { ngan, quyen_de_xuat: _, ten: __, ...map } = parsed.data;
  const the = Object.entries(ngan).map(([path, card]): Card => ({ path: partsOf(path).join("/"), ...card }));
  const seen = new Set<string>();
  for (const card of the) {
    const key = card.path.toLowerCase();
    if (seen.has(key)) throw new Error(`ngăn "${card.path}" khai hai lần`);
    seen.add(key);
    const unknown = card.xong_chay?.find((name) => !Object.hasOwn(map.lenh, name));
    if (unknown) throw new Error(`ngăn "${card.path}" nhắc lệnh "${unknown}" không có trong lenh`);
  }
  return { ...map, the };
}

export interface Setup { workspaces: Workspace[]; notes: string[] }

/** Folders with their maps. Never throws: whatever cannot be read closes only what depends on it. */
export function loadSetup(home: string): Setup {
  const notes: string[] = [];
  let workspaces: Workspace[];
  try {
    workspaces = loadWorkspaces(join(home, "config", "workspaces.yaml"));
  } catch (e) {
    const why = e instanceof AioError ? e.message : "Không đọc được config/workspaces.yaml.";
    return { workspaces: [], notes: [`Danh sách thư mục đang hỏng nên chưa dùng được thư mục nào, sổ việc vẫn dùng được. ${why}`] };
  }
  let doc: Record<string, unknown> = {};
  let broken: string | null = null;
  try {
    const raw: unknown = parse(readFileSync(join(home, "config", "ban-do.yaml"), "utf8")) ?? {};
    if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("phải là một khối, mỗi mục là tên một thư mục");
    doc = raw as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") broken = (e as Error).message.split("\n")[0]!;
  }
  const byName = new Map<string, unknown>();
  const duplicates = new Set<string>();
  for (const [name, value] of Object.entries(doc)) {
    const key = fold(name);
    if (byName.has(key)) duplicates.add(key);
    else byName.set(key, value);
  }
  for (const ws of workspaces) {
    const key = fold(ws.name);
    let why = broken ?? (duplicates.has(key) ? "tên thư mục bị trùng sau khi chuẩn hóa" : null);
    const raw = byName.get(key);
    if (!why && raw !== undefined) {
      try {
        const map = readMap(raw);
        const unsafe = map.the.find((c) => c.path && compartmentState(ws.path, c.path) === "unsafe");
        if (unsafe) throw new Error(`ngăn "${unsafe.path}" không phải đường dẫn an toàn trong thư mục`);
        ws.map = map;
        ws.chua ??= map.chua;
        ws.dung_khi ??= map.dung_khi;
        ws.phan_hanh ??= map.phan_hanh;
      } catch (e) {
        why = (e as Error).message;
      }
    }
    if (why) {
      ws.mapError = why;
      notes.push(`Bản đồ của "${ws.name}" đang hỏng (${why}): chỉ đọc được, chưa ghi hay chạy lệnh cho tới khi sửa config/ban-do.yaml.`);
    }
  }
  return { workspaces, notes };
}

// ---------- which card, and what it allows ----------

/** The nearest card at or above a path, compared part by part. */
export function cardAt(ws: Workspace, segments: string[]): Card | null {
  const path = segments.map((s) => s.normalize("NFC").toLowerCase());
  let best: Card | null = null;
  let depth = -1;
  for (const card of ws.map?.the ?? []) {
    const parts = partsOf(card.path.normalize("NFC").toLowerCase());
    if (parts.length > depth && parts.length <= path.length && parts.every((s, i) => s === path[i])) {
      best = card;
      depth = parts.length;
    }
  }
  return best;
}

export const isLocked = (ws: Workspace, path = ws.path) => !!ws.locked || !!ws.fences?.some(f => f.locked &&
  (path.toLowerCase() + sep).startsWith(f.path.toLowerCase() + sep));
export const effectiveRights = (ws: Workspace): Workspace["rights"] => isLocked(ws) || ws.mapError ? ["doc"] : ws.rights;
const canWrite = (ws: Workspace) => effectiveRights(ws).includes("sua");

/** Where new work goes: the draft card of this folder, else of another folder that may be written. */
export function draftPlace(ctx: Ctx, ws?: Workspace): string | null {
  const all = ctx.workspaces.filter((w) => canWrite(w) && canSee(ctx.client, w.label));
  for (const w of ws && all.includes(ws) ? [ws, ...all] : all) {
    const card = w.map?.the.find((c) => c.vai_tro === "dang_lam" && c.sua === "thang");
    if (card) return `${w.name}:${card.path}`;
  }
  return null;
}

/** tao: a new file. doi: change or delete. den: a file moved here. di: a file moved away. */
export type Act = "tao" | "doi" | "den" | "di";

/** A folder declared inside another has its own rights and cards, so it is changed under its own name only. */
export function requireOwn(ctx: Ctx, ws: Workspace, segments: string[]): void {
  const path = join(ws.path, ...segments).toLowerCase() + sep;
  const inner = ctx.workspaces.find((w) => w !== ws && w.path.length > ws.path.length
    && w.path.toLowerCase().startsWith(ws.path.toLowerCase() + sep) && path.startsWith(w.path.toLowerCase() + sep));
  if (inner) throw new AioError("FORBIDDEN", canSee(ctx.client, inner.label)
    ? `Chỗ này thuộc thư mục "${inner.name}", có quyền và luật riêng. Gọi lại với workspace "${inner.name}".`
    : "Chỗ này thuộc một thư mục khai riêng mà ứng dụng này không được ghi.");
}

/** Putting a change back is allowed where the change was, unless the user has closed that place since. */
export function requireUndo(ctx: Ctx, ws: Workspace, segments: string[]): void {
  requireOwn(ctx, ws, segments);
  const mode = cardAt(ws, segments)?.sua;
  if (mode === "khong" || mode === "lenh") {
    const why = mode === "lenh" ? MODE_WORDS.lenh : "không cho sửa";
    throw new AioError("FORBIDDEN", `Không hoàn tác "${segments.join("/")}": chỗ này giờ ${why}. Người dùng hoàn tác ở trang điều khiển, mục Việc nền.`);
  }
}

/** Throws, with the way that does work, unless the card of `segments` allows the act. */
export function requireWrite(ctx: Ctx, ws: Workspace, segments: string[], act: Act, to?: string[]): void {
  if (ws.mapError) throw new AioError("FORBIDDEN", `Chưa ghi được vào "${ws.name}": bản đồ đang hỏng (${ws.mapError}). Người dùng sửa config/ban-do.yaml.`);
  requireOwn(ctx, ws, segments);
  if (!ws.map) return;
  if (act === "tao" || act === "den") {
    const prefix = segments.join("/").normalize("NFC").toLowerCase() + "/";
    const child = ws.map.the.find(c => c.path.normalize("NFC").toLowerCase().startsWith(prefix));
    if (child) throw new AioError("FORBIDDEN", `Không tạo file "${segments.join("/")}": đây là chỗ của thư mục chứa ngăn "${child.path}".`);
  }
  const card = cardAt(ws, segments);
  // The map guides and narrows named places. A place it does not name is as open as the folder itself.
  if (!card || card.sua === "thang") return;
  const mode = card.sua;
  if (mode === "them" && (act === "tao" || act === "den")) return;
  if (mode === "nhan" && act === "den") return;
  // A delivered file that a newer one replaced goes to the archive.
  if (mode === "nhan" && act === "di" && to && cardAt(ws, to)?.vai_tro === "luu_tru" && card?.vai_tro !== "luu_tru") return;
  const place = segments.join("/");
  const why = `thẻ "${card.path || ws.name}" ghi ${MODE_WORDS[mode]}`;
  const draft = draftPlace(ctx, ws);
  const way = card?.loi_di
    ?? (mode === "lenh" ? `Chạy lệnh có tên bằng command_run: ${Object.keys(ws.map.lenh).join(", ")}`
      : mode === "nhan" ? `Làm ở ${draft ?? "ngăn đang làm"} rồi chuyển tới đây bằng action chuyen`
      : mode === "them" ? "Tạo file mới với tên khác, giữ nguyên file cũ"
      : draft ? `Bản mới thì làm ở ${draft}` : "Hỏi người dùng nên làm ở đâu");
  throw new AioError("FORBIDDEN", `Không ghi vào "${place}": ${why}. ${way.replace(/\.$/, "")}.`, { the: card, loi_di: way });
}

export const MODE_WORDS: Record<(typeof WRITE_MODES)[number], string> = {
  thang: "sửa thẳng", them: "chỉ thêm file mới", nhan: "chỉ nhận bản chuyển tới", lenh: "chỉ đổi bằng lệnh", khong: "không sửa",
};
export const ROLE_WORDS: Record<(typeof PLACE_ROLES)[number], string> = {
  nguon: "nguồn", mau: "mẫu", dang_lam: "đang làm", ket_qua: "kết quả", luu_tru: "bản cũ", ma_nguon: "mã nguồn", may_sinh: "máy sinh", tam: "tạm",
};

/** Changes outside the job's permitted modes. `old`: files that were there before. */
export function offLimits(ws: Workspace, base: string[], changed: string[], old: string[] = [], worker = false): string[] {
  const before = new Set(old);
  return changed.filter((path) => {
    const card = cardAt(ws, [...base, ...partsOf(path)]);
    if (card?.sua === "lenh") return worker;
    return card && card.vai_tro !== "tam" && (card.sua === "khong" || card.sua === "nhan" || (card.sua === "them" && before.has(path)));
  });
}

// ---------- commands ----------

/** A named command of the map, as an argument list. */
export function namedCommand(ws: Workspace, name: string): string[] {
  const names = Object.keys(ws.map?.lenh ?? {});
  const text = names.includes(name) ? ws.map!.lenh[name]! : null;
  if (!text) throw new AioError("NOT_FOUND", names.length
    ? `"${ws.name}" không có lệnh tên "${name}". Các lệnh có tên: ${names.join(", ")}.`
    : `"${ws.name}" chưa khai lệnh nào có tên. Gửi argv thay cho name.`);
  return text.split(/\s+/);
}

/**
 * Steps kept for the user, such as approving a chapter. This catches a model that tries the command;
 * it is not a wall against a script written to get around it.
 */
export function requireNotReserved(ws: Workspace, argv: string[]): void {
  const said = argv.join(" ").toLowerCase().split(/[\s"'`;&|()]+/).filter(Boolean);
  for (const reserved of ws.map?.chi_nguoi_dung ?? []) {
    const [program, ...rest] = reserved.toLowerCase().split(/\s+/);
    let at = 0;
    for (const word of said) if (word === rest[at]) at++;
    if (at === rest.length && said.some((w) => w.includes(program!)))
      throw new AioError("FORBIDDEN", `"${reserved}" là bước duyệt của người dùng, AI không chạy thay. Đưa kết quả cho người dùng xem và nhờ họ tự chạy.`);
  }
}

/** A command that names a folder kept for reference. Like the check above: it stops a model, not a script. */
export function requireNoReference(ctx: Ctx, argv: string[]): void {
  const plain = (s: string) => s.normalize("NFC").toLowerCase().replace(/[\\/]+/g, "/");
  const said = plain(argv.join(" "));
  const locked = ctx.workspaces.find((w) => w.locked && said.includes(plain(w.path)));
  if (locked) throw new AioError("FORBIDDEN", `Lệnh nhắc tới thư mục "${locked.name}" đang khóa chỉ đọc. Đọc nó bằng file_read, workspace_inspect hoặc git_changes.`);
}

// ---------- telling a model ----------

export function cardLine(card: Card): string {
  return [`${card.path || "."} · ${ROLE_WORDS[card.vai_tro]}, ${MODE_WORDS[card.sua]} · ${card.chua}`,
    card.dung_khi && `Dùng khi: ${card.dung_khi}`, card.doc_truoc?.length && `Đọc trước: ${card.doc_truoc.join(", ")}`,
    card.xong_chay?.length && `Xong thì chạy: ${card.xong_chay.join(", ")}`, card.loi_di && `Lưu ý: ${card.loi_di}`].filter(Boolean).join(". ");
}

const RIGHT_WORDS = { doc: "đọc", sua: "sửa", chay: "chạy lệnh", mang: "dùng mạng" } as const;
export const rightsLine = (ws: Workspace): string =>
  ws.mapError ? "bản đồ đang hỏng, chỉ đọc" : isLocked(ws) ? "khóa chỉ đọc, để tham khảo"
    : ws.rights.length === 1 && ws.rights[0] === "doc" ? "chỉ đọc" : ws.rights.map((r) => RIGHT_WORDS[r]).join(", ");

const brief = (text: string): string => (text.length <= 90 ? text : `${text.slice(0, 90).replace(/\s+\S*$/u, "")}…`);

/** One line per folder. `short` is for the instructions a client gets when it connects, which some clients cut at 2 KB. */
export function folderLines(ctx: Ctx, short = false): string[] {
  return ctx.workspaces.filter((w) => canSee(ctx.client, w.label)).map((w) =>
    [`- ${w.name}: ${short ? brief(w.chua ?? "chưa mô tả") : w.chua ?? "chưa mô tả"}`, !short && w.dung_khi && `Dùng khi: ${w.dung_khi}`,
      w.map?.skill.length && `Skill: ${w.map.skill.join(", ")}`, `Quyền: ${rightsLine(w)}`].filter(Boolean).join(". "));
}

/** The way through one folder for one piece of work: read, copy the form of, work in, hand over, check. */
export function pathway(ctx: Ctx, ws: Workspace, skill?: string) {
  const cards = (ws.map?.the ?? []).filter((c) => !skill || !c.skill || c.skill.includes(skill));
  const pick = (...roles: Card["vai_tro"][]) => cards.filter((c) => roles.includes(c.vai_tro)).map(cardLine);
  const some = (key: string, value: string[] | undefined) => (value?.length ? { [key]: value } : {});
  const notes = [ws.map?.vai, ws.map?.phai_hoi && `Hỏi người dùng trước khi: ${ws.map.phai_hoi}`,
    ws.map?.chi_nguoi_dung.length && `Chỉ người dùng chạy: ${ws.map.chi_nguoi_dung.join("; ")}`,
    ws.map?.dat_ten && `Đặt tên file như ${ws.map.dat_ten}`,
    isLocked(ws) && "Thư mục này khóa chỉ đọc, chỉ để tham khảo", ws.mapError && `Bản đồ đang hỏng: ${ws.mapError}`].filter((s): s is string => !!s);
  if (skill && !cards.some(c => c.sua === "thang")) return {
    workspace: ws.name, quyen: rightsLine(ws), ngan: cards.map(cardLine),
    skill: `Đọc skill_get với name ${skill} rồi làm theo`, ...some("luu_y", notes),
  };
  const editable = cards.filter((c) => c.sua === "thang" || (c.sua === "them" && c.vai_tro !== "nguon")).map(cardLine);
  const work = canWrite(ws) ? (editable.length ? editable : ["Cả thư mục, trừ ngăn có thẻ ghi khác"]) : [];
  const elsewhere = work.length ? null : draftPlace(ctx, ws);
  const doing = new Set(work);
  return {
    workspace: ws.name, quyen: rightsLine(ws),
    ...some("doc_truoc", ws.map?.doc_truoc),
    ...some("nguon", pick("nguon").filter((l) => !doing.has(l))), ...some("mau", pick("mau")),
    ...some("lam_o", work.length ? work : elsewhere ? [`${elsewhere} (thư mục này không ghi được)`] : undefined),
    ...some("giao_o", pick("ket_qua").filter((l) => !doing.has(l))),
    ...some("khong_dung_lam_nguon", pick("luu_tru", "may_sinh", "tam")),
    ...(skill ? { skill: `Đọc skill_get với name ${skill} rồi làm theo` } : some("skill", ws.map?.skill)),
    ...(Object.keys(ws.map?.lenh ?? {}).length ? { kiem: ws.map!.lenh } : {}),
    ...some("luu_y", notes),
  };
}

/** Rules a coding worker gets with its task: it edits files itself, so nothing else would tell it. */
export function workerBrief(ws: Workspace): string {
  if (!ws.map) return "";
  const closed = ws.map.the.filter((c) => c.sua !== "thang").map(cardLine);
  return ["Luật của thư mục này:", ...ws.map.doc_truoc.map((f) => `Đọc ${f} trước.`), ...closed.map((l) => `- ${l}`),
    ...(ws.map.chi_nguoi_dung.length ? [`Không bao giờ chạy: ${ws.map.chi_nguoi_dung.join("; ")}.`] : []),
    ...Object.entries(ws.map.lenh).map(([name, command]) => `Lệnh ${name}: ${command}`)].join("\n") + "\n\nViệc cần làm:\n";
}
