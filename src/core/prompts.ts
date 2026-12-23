import { logEvent, mutate, newId } from "./db.ts";
import { AioError } from "./errors.ts";
import { canSee } from "./label.ts";
import { maskSecrets } from "./text.ts";
import { DAY, iso } from "./time.ts";
import type { Ctx, Label } from "./types.ts";

export function currentWork(ctx: Ctx): string | null {
  if (!ctx.client.sessionId) return null;
  const row = ctx.db.prepare("SELECT work_id FROM session WHERE id=?").get(ctx.client.sessionId);
  return typeof row?.work_id === "string" ? row.work_id : null;
}

const MACHINE = "cross-session-message|system-reminder|task-notification|side-sessions-event|ci-monitor-event|teammate-message|local-command-[a-z]+|command-[a-z]+";
const BLOCK = new RegExp(`<(${MACHINE}|pasted_content)\\b[^>]*>[\\s\\S]*?</\\1>`, "gi");
const OPEN = new RegExp(`<(?:${MACHINE}|pasted_content)\\b[\\s\\S]*$`, "i");

// The Claude app opens a brief written by another session with this line; all of it is that session's text.
const BRIEF = /^\s*Background \(from the session that started this one\):/;

/**
 * What the user typed. Clients also send messages from other AI sessions, automatic notices and pasted
 * documents through the same hook, and none of those may later count as the user's own words.
 */
export function ownWords(text: string): string {
  let out = text;
  for (let before = ""; before !== out;) { before = out; out = out.replace(BLOCK, " "); }
  if (BRIEF.test(out)) return "";
  // A block that never closes: everything after it is of unknown origin.
  return out.replace(OPEN, " ").trim();
}

export function recordPrompt(ctx: Ctx, input: { session_id: string; text: string; cwd?: string }) {
  const { session_id, text, cwd } = input;
  if (!session_id.trim()) throw new AioError("INVALID", "Hãy cung cấp mã phiên của câu nhập.");
  // Never cache a prompt in op_log, even if extra fields arrived from a caller.
  return mutate(ctx, "recordPrompt", {}, () => {
    const now = ctx.now();
    const at = iso(now);
    const id = newId("pr");
    ctx.db.prepare("DELETE FROM prompt_log WHERE expires_at<=?").run(at);
    const session = ctx.db.prepare(`INSERT INTO session(id,client,cwd,started_at,last_seen) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen, cwd=coalesce(excluded.cwd,session.cwd)
      WHERE session.client=excluded.client
      RETURNING work_id`).get(session_id, ctx.client.name, cwd ?? null, at, at);
    if (!session) throw new AioError("FORBIDDEN", "Mã phiên này thuộc ứng dụng khác.");
    ctx.db.prepare("INSERT INTO prompt_log(id,session_id,work_id,text,at,expires_at) VALUES(?,?,?,?,?,?)")
      .run(id, session_id, session.work_id!, maskSecrets(text), at, iso(now + 14 * DAY));
    logEvent(ctx, "recordPrompt", id, "ghi", { session_id, work_id: session.work_id });
    return { id };
  });
}

interface Verification {
  ok: boolean;
  prompt_id: string | null;
  full_text: string | null;
  /** The whole sentence or sentences around the quote. This is what gets stored, so a clipped quote cannot hide its context. */
  sentence: string | null;
  why: string;
}

const qualifier = /(?:^|[^\p{L}\p{M}])(?:không|đừng|chưa|khoan|nếu|trừ khi|chứ|chẳng|chả|chỉ khi|miễn là|ngoại trừ|nhưng|cấm|khi nào|nếu như|giả sử|tránh|chớ|thôi|hay|hoặc|or|not|don['’]t|never|unless|if|except|but|avoid|no|cannot|can['’]t)(?=$|[^\p{L}\p{M}])/iu;

/** Sentences of `text` that overlap [from, to), positions counted after collapsing whitespace. */
function around(text: string, from: number, to: number): string {
  let at = 0;
  return text.trim().split(/(?<=[.!?…？])\s+|\n\s*\n/u).map(s => s.trim().replace(/\s+/gu, " ")).filter(s => {
    const start = at;
    at += s.length + 1;
    return start < to && start + s.length > from;
  }).join(" ");
}

export function verifyQuote(ctx: Ctx, input: { quote: string; work_id: string | null }): Verification {
  const miss = { ok: false, prompt_id: null, full_text: null, sentence: null };
  const session = ctx.client.sessionId;
  if (!session) return { ...miss, why: "Không có phiên để đối chiếu. Hãy xác nhận trong phiên có ghi câu nhập." };
  const quote = input.quote.trim().replace(/\s+/gu, " ");
  if ([...quote.replaceAll("[đã che]", "").trim()].length < 8) return { ...miss, why: "Hãy trích nguyên văn ít nhất 8 ký tự." };
  const rows = ctx.db.prepare(`SELECT l.id,l.text,w.label,p.label AS project_label FROM prompt_log l
    LEFT JOIN work w ON w.id=l.work_id LEFT JOIN project p ON p.id=w.project_id
    WHERE l.session_id=? AND (l.work_id=? OR l.work_id IS NULL) AND l.expires_at>?
    ORDER BY l.at DESC,l.rowid DESC`).iterate(session, input.work_id, iso(ctx.now()));
  for (const row of rows) {
    if ([row.label, row.project_label].some(l => l && !canSee(ctx.client, l as Label))) continue;
    const full_text = row.text as string;
    const prompt = full_text.trim().replace(/\s+/gu, " ");
    const start = prompt.indexOf(quote);
    if (start === -1) continue;
    const sentence = around(full_text, start, start + quote.length);
    const match = { prompt_id: row.id as string, full_text, sentence };
    const rest = prompt.slice(0, start) + " " + prompt.slice(start + quote.length);
    if (qualifier.test(rest.normalize("NFC"))) {
      return { ...match, ok: false, why: "Phần bị bỏ có phủ định hoặc điều kiện. Hãy trích nguyên văn cả câu." };
    }
    if (/[?？]["”')\]]*$/u.test(sentence)) {
      return { ...match, ok: false, why: "Đây là câu hỏi, chưa phải lời chốt. Hãy hỏi lại người dùng." };
    }
    return { ...match, ok: true, why: "Khớp nguyên văn. Cần đọc cả câu để xác định ý và phạm vi." };
  }
  return { ...miss, why: "Chưa tìm thấy câu khớp trong phiên này. Hãy kiểm tra lời trích và việc đang mở." };
}
