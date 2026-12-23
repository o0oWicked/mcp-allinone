/** Projects: a name, its aliases and where its sources live. */
import { isAbsolute } from "node:path";
import { badRoot, realFolder } from "./config.ts";
import { indexText, logEvent, mutate, newId } from "./db.ts";
import { AioError } from "./errors.ts";
import { canSee, labelRank } from "./label.ts";
import { fold, maskSecrets } from "./text.ts";
import { iso } from "./time.ts";
import { LABELS, type Coverage, type Ctx, type Label, type Project } from "./types.ts";

export type SourceKind = "repo" | "worktree" | "folder" | "doc";
export interface ProjectSource { kind: SourceKind; path: string }
export interface ProjectSaveInput {
  op_id?: string; project_id?: string; expected_revision?: number;
  name?: string; aliases?: string[]; status?: Project["status"]; goal?: string | null;
  review_every_days?: number | null; label?: Label; sources?: ProjectSource[];
}

const STATUSES: Project["status"][] = ["hoat_dong", "tam_gac", "luu_tru"];
const KINDS: SourceKind[] = ["repo", "worktree", "folder", "doc"];
export const HIDDEN_REASON = "Nhãn dữ liệu cao hơn quyền của kênh này.";

type Row = Omit<Project, "aliases"> & { aliases: string; name_fold: string };
const toProject = ({ name_fold: _, aliases, ...row }: Row): Project => ({ ...row, aliases: JSON.parse(aliases) as string[] });

/** No visibility check: callers must apply `canSee` before showing anything. */
export function projectById(ctx: Ctx, id: string): Project | null {
  const row = ctx.db.prepare("SELECT * FROM project WHERE id=?").get(id) as Row | undefined;
  return row ? toProject(row) : null;
}
const allProjects = (ctx: Ctx): Project[] =>
  (ctx.db.prepare("SELECT * FROM project ORDER BY name_fold").all() as unknown as Row[]).map(toProject);

export function projectSources(ctx: Ctx, projectId: string): ProjectSource[] {
  return ctx.db.prepare("SELECT kind, path FROM project_source WHERE project_id=? ORDER BY path").all(projectId) as unknown as ProjectSource[];
}

const invalid = (message: string) => new AioError("INVALID", message);
const line = (s: string) => maskSecrets(s).replace(/\s+/g, " ").trim();

/** `kept` are the sources already stored: a project saved before the rule stays editable. */
function cleanSources(sources: ProjectSource[], kept: ProjectSource[]): ProjectSource[] {
  const byPath = new Map<string, ProjectSource>();
  for (const s of sources) {
    const path = String(s.path ?? "").trim();
    if (!KINDS.includes(s.kind)) throw invalid(`Loại nguồn phải là một trong: ${KINDS.join(", ")}.`);
    if (!path) throw invalid("Nguồn thiếu đường dẫn. Ghi đường dẫn đầy đủ.");
    if (s.kind !== "doc" && !isAbsolute(path)) throw invalid(`Đường dẫn "${path}" phải là đường dẫn đầy đủ.`);
    if (s.kind !== "doc" && !kept.some((k) => k.kind === s.kind && k.path === path)) {
      const why = badRoot(realFolder(path));
      if (why) throw invalid(`Đường dẫn "${path}" ${why}; chọn một thư mục dự án cụ thể.`);
    }
    byPath.set(path, { kind: s.kind, path });
  }
  return [...byPath.values()];
}

export function projectSave(ctx: Ctx, input: ProjectSaveInput): { project: Project } {
  return mutate(ctx, "project_save", input, () => {
    const old = input.project_id ? projectById(ctx, input.project_id) : null;
    if (input.project_id && !old) throw new AioError("NOT_FOUND", "Không thấy dự án này. Xem danh sách dự án rồi dùng đúng mã.");
    if (old) {
      if (!canSee(ctx.client, old.label)) throw new AioError("FORBIDDEN", "Kênh này không được sửa dự án đó. Sửa trên máy.");
      if (input.expected_revision !== old.revision)
        throw new AioError("STALE_REVISION", "Dự án đã đổi. Xem bản hiện tại rồi gửi lại với expected_revision mới.", { current: old });
    }

    const name = input.name === undefined ? old?.name : line(input.name);
    if (!name || !fold(name)) throw invalid("Dự án cần có tên.");
    const aliases: string[] = [];
    const seen = new Set([fold(name)]);
    for (const a of (input.aliases ?? old?.aliases ?? []).map(line)) {
      if (fold(a) && !seen.has(fold(a))) { seen.add(fold(a)); aliases.push(a); }
    }
    for (const other of allProjects(ctx)) {
      if (other.id === old?.id) continue;
      const clash = [other.name, ...other.aliases].find((n) => seen.has(fold(n)));
      // Name only what the caller typed: the other project may be hidden from this client.
      if (clash) throw invalid(`Tên hoặc biệt danh "${[name, ...aliases].find((n) => fold(n) === fold(clash))}" đã dùng cho dự án khác. Chọn tên khác.`);
    }

    const status = input.status ?? old?.status ?? "hoat_dong";
    if (!STATUSES.includes(status)) throw invalid(`Trạng thái dự án phải là một trong: ${STATUSES.join(", ")}.`);
    const goal = input.goal === undefined ? old?.goal ?? null : input.goal === null ? null : maskSecrets(input.goal).trim() || null;
    const every = input.review_every_days === undefined ? old?.review_every_days ?? null : input.review_every_days;
    if (every !== null && !(Number.isInteger(every) && every > 0)) throw invalid("Nhịp xem lại phải là số ngày nguyên dương.");
    const label = input.label ?? old?.label ?? "noi_bo";
    if (!LABELS.includes(label)) throw invalid(`Nhãn phải là một trong: ${LABELS.join(", ")}.`);
    if (old && labelRank(label) < labelRank(old.label)) throw invalid("Bản này chưa cho hạ nhãn dữ liệu. Giữ nguyên nhãn hoặc nâng lên.");

    const at = iso(ctx.now());
    const project: Project = {
      id: old?.id ?? newId("prj"), name, aliases, status, goal, review_every_days: every, label,
      revision: (old?.revision ?? 0) + 1, created_at: old?.created_at ?? at, updated_at: at,
    };
    ctx.db.prepare(`INSERT INTO project(id,name,name_fold,aliases,status,goal,review_every_days,label,revision,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, name_fold=excluded.name_fold, aliases=excluded.aliases, status=excluded.status,
        goal=excluded.goal, review_every_days=excluded.review_every_days, label=excluded.label, revision=excluded.revision, updated_at=excluded.updated_at`)
      .run(project.id, name, fold(name), JSON.stringify(aliases), status, goal, every, label, project.revision, project.created_at, at);

    if (input.sources) {
      const sources = cleanSources(input.sources, projectSources(ctx, project.id));
      ctx.db.prepare("DELETE FROM project_source WHERE project_id=?").run(project.id);
      const add = ctx.db.prepare("INSERT INTO project_source(id,project_id,kind,path) VALUES(?,?,?,?)");
      for (const s of sources) add.run(newId("src"), project.id, s.kind, s.path);
    }
    if (old && labelRank(label) > labelRank(old.label)) raiseDerived(ctx, project.id, label);

    indexText(ctx, "project", project.id, [name, ...aliases, goal ?? ""].join("\n"));
    const fields = Object.entries(input)
      .filter(([k, v]) => v !== undefined && !["op_id", "project_id", "expected_revision"].includes(k)).map(([k]) => k);
    logEvent(ctx, "project_save", project.id, old ? "sua" : "tao", { fields });
    return { project };
  });
}

/** Works, notes and memory of a project keep the highest label of their inputs, so raising it reaches them. */
function raiseDerived(ctx: Ctx, projectId: string, label: Label): void {
  const lower = LABELS.slice(0, labelRank(label));
  const marks = lower.map(() => "?").join(",");
  const works = "SELECT id FROM work WHERE project_id=?";
  const targets: [string, string, number][] = [
    ["work", "project_id=?", 1],
    ["note", `(project_id=? OR work_id IN (${works}))`, 2],
    ["memory", `(scope_project=? OR scope_work IN (${works}))`, 2],
  ];
  for (const [table, where, n] of targets) {
    const ids = ctx.db.prepare(`UPDATE ${table} SET label=? WHERE ${where} AND label IN (${marks}) RETURNING id`)
      .all(label, ...Array<string>(n).fill(projectId), ...lower) as { id: string }[];
    for (const { id } of ids) logEvent(ctx, "project_save", id, "nang_nhan", { project_id: projectId });
  }
}

const squash = (s: string) => fold(s).replace(/[^\p{L}\p{N}]/gu, "");

/** By id, then name or alias ignoring accents, then also ignoring spaces and punctuation ("muc may"). */
export function projectResolve(ctx: Ctx, nameOrId: string): Project {
  const key = nameOrId.trim();
  const byId = projectById(ctx, key);
  if (byId) {
    if (!canSee(ctx.client, byId.label)) throw new AioError("FORBIDDEN", "Kênh này không được xem dự án đó. Xem trên máy.");
    return byId;
  }
  const visible = allProjects(ctx).filter((p) => canSee(ctx.client, p.label));
  const match = (norm: (s: string) => string) =>
    norm(key) ? visible.filter((p) => [p.name, ...p.aliases].some((n) => norm(n) === norm(key))) : [];
  let hits = match(fold);
  if (!hits.length) hits = match(squash);
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1)
    throw new AioError("AMBIGUOUS", `"${key}" khớp nhiều dự án: ${hits.map((p) => p.name).join(", ")}. Chọn một.`,
      { candidates: hits.map((p) => ({ id: p.id, name: p.name })) });
  throw new AioError("NOT_FOUND", `Không thấy dự án "${key}". Dùng tên hoặc biệt danh đã lưu, hoặc tạo dự án trước.`);
}

export function projectList(ctx: Ctx, input: { status?: Project["status"] } = {}): { items: Project[] } & Coverage {
  const all = allProjects(ctx).filter((p) => !input.status || p.status === input.status);
  const items = all.filter((p) => canSee(ctx.client, p.label));
  const omitted = all.length - items.length;
  return { items, omitted_count: omitted, omitted_reason: omitted ? [HIDDEN_REASON] : [] };
}
