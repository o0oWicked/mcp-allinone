import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agendaGet } from "../assistant/agenda.ts";
import { containsPath, realFolder } from "../core/config.ts";
import { loadSetup } from "../core/cards.ts";
import { logEvent, mutate, openDb } from "../core/db.ts";
import { ownWords, recordPrompt } from "../core/prompts.ts";
import { maskSecrets } from "../core/text.ts";
import { DAY, iso, vnDay, vnDayStart } from "../core/time.ts";
import type { Ctx } from "../core/types.ts";

function start(ctx: Ctx, cwd?: string) {
  const id = ctx.client.sessionId!;
  // Read before the write that marks today as greeted, so a failure here does not cost the daily agenda.
  const agenda = agendaGet(ctx, {}, 0);
  const first = mutate(ctx, "SessionStart", {}, () => {
    const now = ctx.now();
    const day = vnDayStart(vnDay(now));
    const seen = ctx.db.prepare("SELECT 1 FROM event WHERE tool='SessionStart' AND at>=? AND at<? ORDER BY id DESC LIMIT 1")
      .get(iso(day), iso(day + DAY));
    const row = ctx.db.prepare(`INSERT INTO session(id,client,cwd,started_at,last_seen) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen,cwd=coalesce(excluded.cwd,session.cwd)
      WHERE session.client=excluded.client`).run(id, ctx.client.name, cwd ?? null, iso(now), iso(now));
    if (!row.changes) return null;
    logEvent(ctx, "SessionStart", id, "bat_dau");
    return !seen;
  });
  if (first === null) return;
  const items = first ? [...agenda.need_you, ...agenda.overdue, ...agenda.today, ...agenda.waiting] : agenda.overdue;
  const lines = [
    `Mã phiên AIO: ${id}`,
    "Trước khi làm việc, dùng work_open để mở hoặc tiếp tục việc và gửi session_id này khi ghi.",
    "Người dùng chốt điều gì thì ghi ngay bằng work_decide, quote là nguyên văn cả câu.",
    "Gửi work_id từ work_open khi ghi, chạy hoặc giao việc. Thử lại dùng đúng op_id cũ.",
    "Trước khi báo kết quả, dùng work_update ghi mốc, bước tiếp và điều đang chờ cùng ngày xem lại, hoặc work_close kèm bằng chứng nếu đã xong.",
  ];
  const folder = cwd && ctx.workspaces.length ? realFolder(cwd) : undefined;
  const here = folder && ctx.workspaces.filter(w => containsPath(w.path, folder)).sort((a, b) => b.path.length - a.path.length)[0];
  if (here) {
    const purpose = [here.chua, here.dung_khi].filter(Boolean).join(" · ") || "chưa mô tả";
    lines.push(maskSecrets(`Workspace ${here.name} · ${purpose}`).replace(/\s+/gu, " ").slice(0, 240));
  }
  const shown = new Set<string | null>();
  for (const item of items) {
    if (shown.has(item.id)) continue;
    const line = (item.title + " · " + item.why).replace(/\s+/gu, " ").slice(0, 260);
    lines.push("- " + JSON.stringify(line));
    shown.add(item.id);
    if (shown.size === 3) break;
  }
  const additionalContext = lines.join("\n").slice(0, 1200);
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }));
}

function handle(ctx: Ctx, event: string, input: Record<string, unknown>) {
  const id = ctx.client.sessionId!;
  const cwd = typeof input.cwd === "string" ? maskSecrets(input.cwd) : undefined;
  if (event === "SessionStart") return start(ctx, cwd);
  if (event === "UserPromptSubmit" && typeof input.prompt === "string") {
    const row = ctx.db.prepare("SELECT client FROM session WHERE id=?").get(id);
    const text = ownWords(input.prompt);
    if (text && (!row || row.client === ctx.client.name)) {
      recordPrompt(ctx, { session_id: id, text: maskSecrets(text), cwd });
    }
  }
  if (event === "Stop") {
    mutate(ctx, "Stop", {}, () => {
      const row = ctx.db.prepare("UPDATE session SET last_seen=? WHERE id=? AND client=?")
        .run(iso(ctx.now()), id, ctx.client.name);
      if (row.changes) logEvent(ctx, "Stop", id, "ket_thuc");
    });
  }
}

// The user is waiting on this process, so give up on a busy ledger well before the client's own limit.
const LOCK_WAIT_MS = 1500;

/** Throws on any failure; main.ts stays silent about it so a hook never disturbs the client. */
export function runHook(path: string, name: string, requested?: string) {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const event = requested || input?.hook_event_name;
  if (!["SessionStart", "UserPromptSubmit", "Stop"].includes(event) || typeof input?.session_id !== "string") return;
  const sessionId = maskSecrets(input.session_id);
  if (!/^[\w.:-]{1,160}$/.test(sessionId)) return;
  const db = openDb(path, LOCK_WAIT_MS);
  try {
    const ctx: Ctx = { db, now: Date.now, workspaces: [], client: { name, sessionId, maxLabel: "khach_hang" } };
    if (event === "SessionStart" && typeof input.cwd === "string" && /^[a-z]:[\\/]/i.test(input.cwd)) {
      ctx.workspaces = loadSetup(join(dirname(path), "..")).workspaces;
    }
    handle(ctx, event, input);
  } finally { db.close(); }
}
