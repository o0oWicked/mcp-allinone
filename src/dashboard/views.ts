/** Plain-language views of the folder rules and decisions. */
import { mapProblem } from "./diagnostics.ts";
import { loadSetup, MODE_WORDS, ROLE_WORDS } from "../core/cards.ts";
import { compartmentState } from "../core/config.ts";
import { memorySearch } from "../core/memory.ts";
import { fold } from "../core/text.ts";
import type { Ctx } from "../core/types.ts";

function mapIssue(name: string, raw?: string) {
  if (!raw) return { loi_ban_do: null };
  const error = mapProblem(name, raw);
  return { loi_ban_do: error.message, chi_tiet_ban_do: error.detail.chi_tiet };
}

/** The description and map of each declared folder, by folded name. */
export function folderMaps(home: string) {
  return new Map(loadSetup(home).workspaces.map((ws) => [fold(ws.name), {
    chua: ws.chua ?? null,
    dung_khi: ws.dung_khi ?? null,
    ...mapIssue(ws.name, ws.mapError),
    ban_do: ws.map ? {
      lenh: ws.map.lenh,
      chi_nguoi_dung: ws.map.chi_nguoi_dung,
      phai_hoi: ws.map.phai_hoi ?? null,
      doc_truoc: ws.map.doc_truoc,
      the: ws.map.the.map((c) => ({
        path: c.path, vai_tro: ROLE_WORDS[c.vai_tro], mode: c.sua, sua: MODE_WORDS[c.sua], chua: c.chua,
        dung_khi: c.dung_khi ?? null, loi_di: c.loi_di ?? null, doc_truoc: c.doc_truoc ?? [], xong_chay: c.xong_chay ?? [],
        co: c.path ? compartmentState(ws.path, c.path) : "ok",
      })),
    } : null,
  }]));
}

const clients = new Map(Object.entries({
  "claude-code": "Claude Code", "codex-cli": "Codex", chatgpt: "ChatGPT", gemini: "Gemini", console: "Anh", cli: "Anh",
}));
const actions = new Map(Object.entries({
  bat_dau: "mở phiên làm việc", ket_thuc: "kết thúc lượt làm việc", tiep_tuc: "tiếp tục một việc",
  cap_nhat: "cập nhật một việc", hoan_tac: "hoàn tác một thay đổi", huy: "hủy một mục", xong: "đánh dấu đã xong",
  bi_thay: "thay thế một mục trong Trí nhớ", hieu_luc: "lưu một mục vào Trí nhớ", ung_vien: "gửi một mục để anh duyệt",
  xung_dot: "ghi nhận hai nội dung mâu thuẫn", xac_nhan: "xác nhận một mục trong Trí nhớ", thu_hoi: "thu hồi một mục trong Trí nhớ",
  giu_cai_nay: "chọn nội dung cần giữ", gan_aio: "kết nối ứng dụng với AIO", go_aio: "ngắt kết nối với AIO",
  sao_luu: "sao lưu sổ", xuat_markdown: "xuất bản để đọc", xoa_cau_nhap: "xóa các câu đã nhập",
  bo_sung: "bổ sung ghi chú", nang_nhan: "tăng mức bảo mật", doi_ngay: "dời ngày", mo_lai: "mở lại một việc",
  gan_du_an: "xếp ghi chú vào dự án", viec_nen_dung: "yêu cầu dừng việc nền", file_hoan_tac: "hoàn tác thay đổi file",
  start: "bắt đầu việc nền", end: "kết thúc việc nền", cancel: "hủy việc nền",
}));
const folderActions = new Map(Object.entries({
  thu_muc_them: "thêm", thu_muc_sua: "sửa thông tin", thu_muc_bo: "bỏ", khoa: "khóa", mo_khoa: "mở khóa",
  doi_phan_giau: "đổi phần giấu của", doi_cach_sua: "đổi cách sửa bên trong",
}));
const rights = new Map(Object.entries({ doc: "đọc", sua: "sửa file", chay: "chạy lệnh", mang: "dùng mạng" }));
function describeRights(state: { chi_doc?: boolean; quyen: string[] }) {
  if (state.chi_doc || state.quyen.length === 1) return "chỉ xem";
  return state.quyen.map((r) => rights.get(r)).filter(Boolean).join(", ");
}

/** Only explicitly recognised, human-facing fields go into the summary. */
export function eventSentence(row: Record<string, unknown>): string {
  const actor = clients.get(String(row.client)) ?? "Một ứng dụng";
  const action = String(row.action), tool = String(row.tool);
  const say = (words: string) => `${actor} ${words}.`;
  try {
    const d = JSON.parse(String(row.detail));
    if (tool === "settings") {
      const folder = `thư mục “${row.object_id}”`;
      if (["doi_muc", "quyen_bat", "quyen_tat"].includes(action))
        return say(`đổi quyền của ${folder} từ ${describeRights(d.truoc)} sang ${describeRights(d.sau)}`);
      if (folderActions.has(action)) return say(`${folderActions.get(action)} ${folder}`);
      if (action === "chatgpt_muc" || action === "gemini_muc") return say(`đổi mức đọc của ${clients.get(String(row.object_id)) ?? "ứng dụng"}`);
    }
    if (action === "ghi" && Array.isArray(d.files) && d.files.length) {
      const f = d.files[0];
      const verb = new Map(Object.entries({ tao: "tạo", thay: "sửa", xoa: "xóa", chuyen: "chuyển" })).get(f.action) ?? "đổi";
      if (typeof f.path === "string" && typeof f.workspace === "string")
        return say(`${verb} file ${f.path.split(/[\\/]/).pop()} trong ${f.workspace}${d.files.length > 1 ? ` và xử lý ${d.files.length - 1} file khác` : ""}`);
    }
    if (tool === "note_capture" && action === "tao") return say(d.note_id ? "tạo một mục từ ghi chú" : "lưu một ghi chú");
  } catch { /* Old events may have no structured detail. */ }
  if (tool === "recordPrompt") return say("lưu câu anh đã nhập");
  if (tool === "workOpen" && action === "tao") return say("tạo một việc");
  if (tool === "project_save" && (action === "tao" || action === "sua")) return say(action === "tao" ? "tạo một dự án" : "cập nhật dự án");
  return say(actions.get(action) ?? "ghi nhận một hoạt động trong sổ");
}

/** Every decision ever written down, newest first, with where it belongs and what took its place. */
export function decisionBook(ctx: Ctx) {
  const { items, omitted_reason } = memorySearch(ctx, { kind: "quyet_dinh", include_inactive: true });
  const rows = <T>(sql: string) => ctx.db.prepare(sql).all() as T[];
  const works = new Map(rows<{ id: string; title: string; project_id: string | null }>("SELECT id, title, project_id FROM work").map((w) => [w.id, w]));
  const projects = new Map(rows<{ id: string; name: string }>("SELECT id, name FROM project").map((p) => [p.id, p.name]));
  const byId = new Map(items.map((m) => [m.id, m]));
  const newer = new Map(rows<{ memory_id: string; target_memory: string }>(
    "SELECT memory_id, target_memory FROM memory_dep WHERE kind='thay_cho' AND target_memory IS NOT NULL ORDER BY rowid",
  ).map((d) => [d.target_memory, d.memory_id]));

  const list = [...items].sort((a, b) => b.created_at.localeCompare(a.created_at)).map((m) => {
    const work = m.scope_work ? works.get(m.scope_work) : undefined;
    const projectId = m.scope_project ?? work?.project_id ?? null;
    const by = byId.get(newer.get(m.id) ?? "");
    return {
      id: m.id, body: m.body, reason: m.reason, quote: m.quote, status: m.status, said_by: m.said_by, label: m.label,
      revision: m.revision, created_at: m.created_at,
      work_id: m.scope_work, work: work?.title ?? null, project_id: projectId, project: projects.get(projectId ?? "") ?? null,
      replaced_by: by ? { id: by.id, body: by.body, created_at: by.created_at } : null,
      // Only what reviewDecide accepts for "xac_nhan": what the user has not confirmed yet.
      confirmable: m.said_by !== "anh" && (m.status === "ung_vien" || m.status === "hieu_luc"),
    };
  });
  const used = new Set(list.map((d) => d.project_id));
  return {
    items: list, omitted_reason,
    projects: [...projects].filter(([id]) => used.has(id)).map(([id, name]) => ({ id, name })),
  };
}
