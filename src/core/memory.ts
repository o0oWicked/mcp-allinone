import { basisLabel, indexText, inheritedMemoryLabels, logEvent, mutate, newId } from "./db.ts";
import { AioError } from "./errors.ts";
import { canSee, maxLabel } from "./label.ts";
import { currentWork, verifyQuote } from "./prompts.ts";
import { fileSource, inspectSources, isStale, provenSource, type SourceState } from "./sources.ts";
import { ftsQuery } from "./text.ts";
import { DAY, iso } from "./time.ts";
import type { Coverage, Ctx, Label, Memory, MemoryKind, Pack, Work } from "./types.ts";

interface Scope {
  scope_work?: string;
  scope_project?: string;
  scope_pack?: Pack;
  label?: Label;
}

interface RecordInput extends Scope {
  op_id?: string;
  kind: MemoryKind;
  body: string;
  reason?: string;
  condition?: string;
  quote?: string;
  source?: { kind: string; ref: string; hash?: string };
  replaces?: string[];
  based_on?: string[];
}

export function requireVisible(ctx: Ctx, label: Label) {
  if (!canSee(ctx.client, label)) throw new AioError("FORBIDDEN", "Hãy dùng ứng dụng được phép xem dữ liệu này.");
}

export function projectLabel(ctx: Ctx, id: string | null): Label {
  if (id === null) return "cong_khai";
  const row = ctx.db.prepare("SELECT label FROM project WHERE id=?").get(id);
  if (!row) throw new AioError("NOT_FOUND", "Không tìm thấy dự án. Hãy kiểm tra mã dự án.");
  return row.label as Label;
}

function scopeLabel(ctx: Ctx, scope: Scope): Label {
  let label = maxLabel(scope.label ?? "noi_bo", projectLabel(ctx, scope.scope_project ?? null),
    scope.scope_pack === "erp" ? "khach_hang" : "cong_khai");
  if (scope.scope_work != null) {
    const work = ctx.db.prepare("SELECT label,project_id,packs FROM work WHERE id=?").get(scope.scope_work);
    if (!work) throw new AioError("NOT_FOUND", "Không tìm thấy việc. Hãy kiểm tra mã việc.");
    label = maxLabel(label, work.label as Label, projectLabel(ctx, work.project_id as string | null));
    requireVisible(ctx, label);
    if ((scope.scope_project && scope.scope_project !== work.project_id)
      || (scope.scope_pack && !JSON.parse(work.packs as string).includes(scope.scope_pack))) {
      throw new AioError("INVALID", "Hãy chọn dự án và gói đúng với việc này.");
    }
  }
  requireVisible(ctx, label);
  return label;
}

export type SearchItem = Memory & { source_state: string; source: SourceState; source_ref: string | null; disputed_by: string[] };
type SearchResult = { items: SearchItem[] } & Coverage;
interface SearchInput {
  query?: string;
  kind?: MemoryKind;
  pack?: Pack;
  project_id?: string;
  work_id?: string;
  include_inactive?: boolean;
  limit?: number;
}

// Re-evaluate inherited labels on read in case a project was reclassified.
const memorySql = `${inheritedMemoryLabels}
  SELECT m.*,w.label work_label,p.label project_label,wp.label parent_label,
    (SELECT group_concat(label) FROM inherited WHERE id=m.id) inherited_labels
  FROM memory m LEFT JOIN work w ON m.scope_work=w.id
  LEFT JOIN project p ON m.scope_project=p.id LEFT JOIN project wp ON w.project_id=wp.id`;

type Joined = Memory & {
  work_label: Label | null; project_label: Label | null; parent_label: Label | null;
  inherited_labels: string | null;
};

function toItem(ctx: Ctx, row: Joined): Memory | null {
  const { work_label, project_label, parent_label, inherited_labels, ...m } = row;
  m.label = maxLabel(m.label, work_label ?? "cong_khai", project_label ?? "cong_khai", parent_label ?? "cong_khai",
    ...(inherited_labels?.split(",") ?? []) as Label[]);
  return canSee(ctx.client, m.label) ? m : null;
}

export function memoryById(ctx: Ctx, id: string): Memory {
  const row = ctx.db.prepare(`${memorySql} WHERE m.id=?`).get(id) as unknown as Joined | undefined;
  if (!row) throw new AioError("NOT_FOUND", "Không tìm thấy mục. Hãy kiểm tra mã trí nhớ.");
  const item = toItem(ctx, row);
  if (!item) throw new AioError("FORBIDDEN", "Hãy chọn mục được phép xem.");
  return item;
}

export function needsCheck(m: SearchItem) {
  return m.said_by !== "anh" && isStale(m.source);
}

function sourceText(m: Memory, source: SourceState, ref: string | null) {
  if (isStale(source)) {
    if (m.said_by === "anh") return m.status === "hieu_luc" ? `${source.why}, lời anh vẫn có hiệu lực` : source.why;
    const warning = source.state === "khong_con" ? "nguồn không còn" : "nguồn đã đổi";
    return `${warning}, kiểm lại trước khi dùng (${source.why})`;
  }
  if (source.state !== "chua_kiem" || !ref) return source.why;
  if (!ref.includes(":")) return `chưa kiểm lại từ ${m.created_at}`;
  return `chưa kiểm lại · ${source.why}`;
}

export function withSources(ctx: Ctx, items: Memory[]): SearchItem[] {
  const { states, refs } = inspectSources(ctx, items);
  const links = items.length ? conflictLinks(ctx) : [];
  const seen = (id: string) => {
    try { return !!memoryById(ctx, id); } catch (e) { if (e instanceof AioError) return false; throw e; }
  };
  return items.map(m => {
    const source = states.get(m.id)!;
    const source_ref = refs.get(m.id) ?? null;
    // Whoever sees the version in use must also learn that someone disputes it.
    const disputed_by = links.filter(l => l.original === m.id && seen(l.proposal)).map(l => l.proposal);
    return { ...m, source, source_ref, source_state: sourceText(m, source, source_ref), disputed_by };
  });
}

export function conflictLinks(ctx: Ctx) {
  return ctx.db.prepare(`SELECT d.memory_id AS proposal,d.target_memory AS original
    FROM memory_dep d JOIN memory m ON m.id=d.memory_id
    WHERE d.kind='xung_dot' AND m.status='xung_dot' AND d.target_memory IS NOT NULL`)
    .all() as { proposal: string; original: string }[];
}

/** Everything an open conflict must close once `id` is settled. Other versions in use that `id` never touched stay. */
export function conflictSides(ctx: Ctx, id: string): Memory[] {
  const links = conflictLinks(ctx);
  const originals = links.filter(l => l.proposal === id).map(l => l.original);
  const against = new Set(originals.length ? originals : [id]);
  const ids = new Set([...originals, ...links.filter(l => against.has(l.original)).map(l => l.proposal)]);
  ids.delete(id);
  return [...ids].map(other => memoryById(ctx, other)).filter(m => m.status === "hieu_luc" || m.status === "xung_dot");
}

function search(ctx: Ctx, input: SearchInput, work?: Work, section?: "quyet_dinh" | "tri_nho"): SearchResult {
  const where = ["1"];
  const args: string[] = [];
  if (!input.include_inactive) {
    where.push("m.status NOT IN ('bi_thay','thu_hoi')", "(m.status!='ung_vien' OR m.created_at>?)");
    args.push(iso(ctx.now() - 60 * DAY));
  }
  if (input.query?.trim()) {
    const q = ftsQuery(input.query);
    if (!q) return { items: [], omitted_count: 0, omitted_reason: [] };
    where.push("m.id IN (SELECT ref FROM search_fts WHERE kind='memory' AND search_fts MATCH ?)");
    args.push(q);
  }
  for (const [column, value] of Object.entries({
    kind: input.kind, scope_pack: input.pack, scope_project: input.project_id, scope_work: input.work_id,
  })) {
    if (value != null) {
      where.push(`m.${column}=?`);
      args.push(value);
    }
  }
  if (work) {
    // All specified scopes must match. A shared pack alone cannot cross project boundaries.
    const matches = `(m.scope_work IS NULL OR m.scope_work=?) AND (m.scope_project IS NULL OR m.scope_project=?)
      AND (m.scope_pack IS NULL OR m.scope_pack IN (SELECT value FROM json_each(?)))`;
    where.push(`((${matches}) OR (m.status='xung_dot' AND m.id IN (
      SELECT d.memory_id FROM memory_dep d JOIN memory t ON t.id=d.target_memory
      WHERE d.kind='xung_dot' AND t.scope_work=?)))`);
    args.push(work.id, work.project_id ?? "", JSON.stringify(work.packs));
    args.push(work.id);
    const decisions = "(m.status='xung_dot' OR (m.kind='quyet_dinh' AND m.status='hieu_luc'))";
    if (section === "quyet_dinh") where.push(decisions);
    if (section === "tri_nho") where.push("NOT " + decisions);
  }
  const rows = ctx.db.prepare(`${memorySql} WHERE ${where.join(" AND ")}
    ORDER BY CASE m.status WHEN 'hieu_luc' THEN 0 WHEN 'xung_dot' THEN 1 WHEN 'ung_vien' THEN 2 ELSE 3 END,
      m.updated_at DESC,m.rowid DESC`).iterate(...args);
  const visible: Memory[] = [];
  let hidden = 0;
  for (const row of rows) {
    const item = toItem(ctx, row as unknown as Joined);
    if (!item) hidden++;
    else visible.push(item);
  }
  const items = withSources(ctx, visible).sort((a, b) => Number(needsCheck(a)) - Number(needsCheck(b)));
  const extra = input.limit == null ? [] : items.splice(input.limit);
  const over = extra.length, conflicts = extra.filter(m => m.status === "xung_dot").length;
  const omitted_reason: string[] = [];
  // A client below the top label is told the rule, never whether this very query matched something it may not see.
  if (ctx.client.maxLabel !== "khach_hang") {
    hidden = 0;
    omitted_reason.push("Ứng dụng này không xem được mục có nhãn cao hơn mức được phép.");
  }
  if (hidden) omitted_reason.push("Bị giới hạn theo nhãn dữ liệu.");
  if (over) omitted_reason.push(`Vượt giới hạn kết quả. Còn ${conflicts} xung đột chưa hiển thị. Hãy tăng limit.`);
  return { items, omitted_count: hidden + over, omitted_reason };
}

export function memorySearch(ctx: Ctx, input: SearchInput): SearchResult {
  return search(ctx, input);
}

export function memoriesForWork(ctx: Ctx, work: Work, section?: "quyet_dinh" | "tri_nho", include_inactive?: boolean): SearchResult {
  return search(ctx, { include_inactive }, work, section);
}

function replacement(ctx: Ctx, id: string, input: RecordInput, tool: string, byUser: boolean) {
  const old = memoryById(ctx, id);
  if (tool === "workDecide" && (old.scope_work !== input.scope_work || old.kind !== "quyet_dinh")) {
    throw new AioError("INVALID", "Hãy chọn quyết định thuộc chính việc này.");
  }
  // Only the user's own words settle a conflict.
  if (old.status !== "hieu_luc" && !(byUser && old.status === "xung_dot")) {
    throw new AioError("BAD_TRANSITION", "Mục này không còn hiệu lực. Hãy chọn lại mục cần thay.");
  }
  return old;
}

export function sourceIdInTx(ctx: Ctx, source: { kind: string; ref: string; hash?: string }) {
  const hash = source.hash ?? null;
  const existing = ctx.db.prepare("SELECT id FROM source WHERE kind=? AND ref=? AND hash IS ?")
    .get(source.kind, source.ref, hash);
  if (existing) return existing.id as string;
  const id = newId("src");
  ctx.db.prepare("INSERT INTO source VALUES(?,?,?,?,?)").run(id, source.kind, source.ref, hash, iso(ctx.now()));
  return id;
}

// Caller owns the mutate transaction, including any changes to the work.
export function recordMemoryInTx(ctx: Ctx, input: RecordInput, tool: "memoryRecord" | "workDecide" | "workClose") {
  if (!input.body?.trim()) throw new AioError("INVALID", "Hãy nhập nội dung cần ghi nhớ.");
  let label = scopeLabel(ctx, input);
  const work_id = input.scope_work ?? currentWork(ctx);
  const proof = input.quote ? verifyQuote(ctx, { quote: input.quote, work_id }) : null;
  if (proof?.ok && work_id && !input.scope_work) {
    label = maxLabel(label, scopeLabel(ctx, { scope_work: work_id, label }));
  }
  const source = input.source;
  if (source && (!source.ref?.trim() || !source.kind?.trim())) {
    throw new AioError("INVALID", "Hãy cung cấp loại và địa chỉ nguồn.");
  }
  // A caller can invent a hash, so only a file this machine reads back counts as evidence.
  const sourced = source && provenSource(ctx, source);
  const said_by = proof?.ok ? "anh" : sourced ? "nguon" : "ai";
  const needsQuote = !input.scope_work && ["so_thich", "quyet_dinh"].includes(input.kind);
  const active = !!proof?.ok || tool === "workDecide" || (sourced && !needsQuote);
  const chosen = [...new Set(input.replaces)].map(id => replacement(ctx, id, input, tool, !!proof?.ok));
  const targets = [...new Map((proof?.ok ? chosen.flatMap(m => [m, ...conflictSides(ctx, m.id)]) : chosen).map(m => [m.id, m])).values()];
  const bases = [...new Set(input.based_on ?? ctx.basedOn)];
  label = maxLabel(label, basisLabel(ctx, bases));
  if (source?.kind === "file") label = maxLabel(label, fileSource(ctx, source.ref)?.workspace?.label ?? "cong_khai");
  requireVisible(ctx, label);
  const conflict = !proof?.ok && targets.some(t => t.said_by === "anh");
  const status = conflict ? "xung_dot" : active ? "hieu_luc" : "ung_vien";
  for (const old of targets) label = maxLabel(label, old.label);
  const at = iso(ctx.now());
  const id = newId("mem");
  const memory = { ...ctx.db.prepare(`INSERT INTO memory(id,kind,body,reason,condition,scope_pack,scope_project,
    scope_work,said_by,quote,prompt_id,status,label,created_at,updated_at,verified_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).get(id, input.kind, input.body, input.reason ?? null,
    input.condition ?? null, input.scope_pack ?? null, input.scope_project ?? null, input.scope_work ?? null,
    said_by, proof?.ok ? proof.sentence : null, proof?.ok ? proof.prompt_id : null, status, label, at, at,
    said_by === "ai" ? null : at) } as unknown as Memory;
  if (source) {
    ctx.db.prepare("INSERT INTO memory_dep(memory_id,kind,target_source) VALUES(?,'dua_vao',?)").run(id, sourceIdInTx(ctx, source));
  }
  for (const base of bases) {
    ctx.db.prepare("INSERT INTO memory_dep(memory_id,kind,target_memory) VALUES(?,'dua_vao',?)").run(id, base);
  }
  for (const old of targets) {
    if (status === "ung_vien") continue;
    if (!conflict) {
      ctx.db.prepare("UPDATE memory SET status='bi_thay',updated_at=?,revision=revision+1 WHERE id=?").run(at, old.id);
      logEvent(ctx, tool, old.id, "bi_thay", { memory_id: id });
    }
    ctx.db.prepare("INSERT INTO memory_dep(memory_id,kind,target_memory) VALUES(?,?,?)")
      .run(id, conflict ? "xung_dot" : "thay_cho", old.id);
  }
  indexText(ctx, "memory", id, [memory.body, memory.reason, memory.condition].join(" "));
  logEvent(ctx, tool, id, status, { scope_work: memory.scope_work, scope_project: memory.scope_project });
  const scope = [memory.scope_work && `việc ${memory.scope_work}`, memory.scope_project && `dự án ${memory.scope_project}`,
    memory.scope_pack && `gói ${memory.scope_pack}`].filter(Boolean).join(", ") || "cá nhân";
  const notes = [`Phạm vi ${scope}.`];
  if (proof?.ok) notes.push(proof.why);
  else {
    notes.push("Chưa xác nhận là lời anh.");
    if (proof) notes.push(proof.why);
    if (source && !sourced) notes.push("Chưa đối chiếu được nguồn: cần tệp trong thư mục đã khai và đúng mã băm file_read vừa trả về.");
    if (needsQuote) notes.push("Cần lời trích đã đối chiếu để áp dụng ngoài một việc.");
  }
  if (conflict) notes.push("Có xung đột. Giữ nguyên mục đang có hiệu lực.");
  if (status === "ung_vien") notes.push("Chỉ ghi ứng viên, chưa áp dụng.");
  return { memory, note: notes.join(" ") };
}

export function memoryRecord(ctx: Ctx, input: RecordInput) {
  const result = mutate(ctx, "memoryRecord", input, () => recordMemoryInTx(ctx, input, "memoryRecord"));
  // A cached result may predate a change in the project's label or this client's clearance.
  if (input.op_id) memoryById(ctx, result.memory.id);
  return result;
}
