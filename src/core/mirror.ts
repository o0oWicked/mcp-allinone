import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logEvent, mutate, newId } from "./db.ts";
import { AioError } from "./errors.ts";
import { replaceFile } from "./replace.ts";
import { memorySearch } from "./memory.ts";
import { projectList, projectSources } from "./project.ts";
import { workSearch } from "./work.ts";
import type { Ctx, Memory, Project, Work } from "./types.ts";

const manifest = ".aio-manifest.json";
const folders = ["du-an", "viec", "tri-nho"];
const pagePath = /^(?:du-an\/prj|viec\/w|tri-nho\/mem)_[0-9a-f]{10}\.md$/;
const status = {
  hoat_dong: "đang hoạt động", tam_gac: "tạm gác", luu_tru: "lưu trữ", mo: "mở", dang_lam: "đang làm",
  dang_cho: "đang chờ", xong: "đã xong", huy: "đã hủy", ung_vien: "ứng viên", xung_dot: "xung đột",
  bi_thay: "đã bị thay thế", thu_hoi: "đã thu hồi", hieu_luc: "có hiệu lực",
};
const kind = { quyet_dinh: "Quyết định", su_that: "Sự thật", so_thich: "Sở thích", bai_hoc: "Bài học", cach_lam: "Cách làm" };

// JSON scalars and arrays are valid YAML. Keep each field on one physical line.
function page(row: Project | Work | Memory, title: string, fields: Record<string, string | null>,
  sources: string[], replaces: string[] = []) {
  const meta = { id: row.id, trang_thai: row.status, nhan: row.label, ai_noi: "said_by" in row ? row.said_by : null,
    nguon: sources, thay_cho: replaces, ngay: row.updated_at };
  const lines = ["---"];
  for (const [key, value] of Object.entries(meta)) {
    const encoded = JSON.stringify(value).replace(/[\u0085\u2028\u2029]/gu, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    lines.push(`${key}: ${encoded}`);
  }
  lines.push("---", "", `# ${title}`, "", `Trạng thái · ${status[row.status]}`);
  for (const [heading, text] of Object.entries(fields)) {
    if (!text) continue;
    // Four-space indentation keeps arbitrary Markdown, HTML, fences and YAML literal.
    lines.push("", `## ${heading}`, "", ...text.split(/\r\n|[\r\n\u0085\u2028\u2029]/u).map(line => "    " + line));
  }
  return lines.join("\n") + "\n";
}

function pages(ctx: Ctx) {
  const result = new Map<string, string>();
  for (const p of projectList(ctx).items) {
    const refs = projectSources(ctx, p.id).map(s => s.path);
    result.set(`du-an/${p.id}.md`, page(p, "Dự án", {
      "Tên": p.name, "Tên khác": p.aliases.join(", "), "Mục tiêu": p.goal, "Nguồn": refs.join("\n"),
    }, refs));
  }
  for (const w of workSearch(ctx, {}).items) {
    result.set(`viec/${w.id}.md`, page(w, "Việc", {
      "Tên": w.title, "Mục tiêu": w.goal, "Dự án": w.project_id, "Gói nghề": w.packs.join(", "),
      "Phụ trách": w.holder, "Bước tiếp": w.next_step, "Đang chờ": w.waiting_for, "Hạn": w.due_at,
    }, []));
  }
  const edges = ctx.db.prepare("SELECT kind,target_memory FROM memory_dep WHERE memory_id=? AND target_memory IS NOT NULL");
  for (const m of memorySearch(ctx, { include_inactive: true }).items) {
    const deps = edges.all(m.id);
    const ids = (relation: string) => deps.filter(d => d.kind === relation).map(d => String(d.target_memory));
    const refs = [...(m.source_ref ? [m.source_ref] : []), ...ids("dua_vao")];
    const replaces = ids("thay_cho");
    result.set(`tri-nho/${m.id}.md`, page(m, kind[m.kind], {
      "Nội dung": m.body, "Ai nói": { anh: "Anh", ai: "AI", nguon: "Nguồn" }[m.said_by],
      "Phạm vi": [m.scope_work, m.scope_project, m.scope_pack].filter(Boolean).join(", ") || "Cá nhân",
      "Lý do": m.reason, "Điều kiện": m.condition, "Lời trích": m.quote,
      "Nguồn": refs.join("\n"), "Kiểm nguồn": m.source_state, "Thay cho": replaces.join(", "),
      "Xung đột với": m.status === "xung_dot" ? ids("xung_dot").join(", ") : null,
    }, refs, replaces));
  }
  return result;
}

function invalidMirror(): never {
  throw new AioError("INVALID", "Hãy kiểm tra danh sách tệp xuất, liên kết và tệp trùng tên hoặc chọn thư mục trống.");
}

function existing(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) invalidMirror();
  return !!stat;
}

function writePage(path: string, text: string) {
  const temp = path + "." + newId("tmp");
  writeFileSync(temp, text, { flag: "wx" });
  try { replaceFile(temp, path); }
  catch (error) { unlinkSync(temp); throw error; }
}

export function exportMarkdown(ctx: Ctx, dir: string) {
  return mutate(ctx, "exportMarkdown", {}, () => {
    const output = pages(ctx);
    const list = join(dir, manifest);
    let removed = 0;
    try {
      mkdirSync(dir, { recursive: true });
      for (const name of folders) {
        const path = join(dir, name);
        mkdirSync(path, { recursive: true });
        if (!lstatSync(path).isDirectory()) invalidMirror();
      }
      const old = existing(list) ? JSON.parse(readFileSync(list, "utf8")) : { version: 1, files: [] };
      if (old?.version !== 1 || !Array.isArray(old.files)) invalidMirror();
      const owned = new Set<string>(old.files);
      for (const name of owned) if (typeof name !== "string" || !pagePath.test(name)) invalidMirror();
      for (const name of output.keys()) {
        if (!pagePath.test(name) || (existing(join(dir, name)) && !owned.has(name))) invalidMirror();
      }
      for (const [name, text] of output) writePage(join(dir, name), text);
      for (const name of owned) {
        if (output.has(name) || !existing(join(dir, name))) continue;
        unlinkSync(join(dir, name));
        removed++;
      }
      writePage(list, JSON.stringify({ version: 1, files: [...output.keys()] }, null, 2) + "\n");
    } catch (e) {
      if (e instanceof AioError) throw e;
      throw new AioError("INVALID", "Không xuất được Markdown. Hãy kiểm tra quyền ghi và tệp danh sách trong thư mục đích.");
    }
    logEvent(ctx, "exportMarkdown", null, "xuat_markdown");
    return { written: output.size, removed, dir };
  });
}
