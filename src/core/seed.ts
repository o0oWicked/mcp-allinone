// Loads config/projects.yaml into the ledger. There is no MCP tool for this on purpose:
// which projects exist and how sensitive they are is the user's call, made in a file.
import { existsSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { AioError } from "./errors.ts";
import { projectList, projectSave, projectSources } from "./project.ts";
import { fold } from "./text.ts";
import { LABELS, type Ctx } from "./types.ts";

const FILE = z.array(z.strictObject({
  ten: z.string().min(1).max(200),
  biet_danh: z.array(z.string().min(1).max(200)).default([]),
  muc_tieu: z.string().max(4000).optional(),
  xem_lai_moi_ngay: z.int().positive().optional(),
  nhan: z.enum(LABELS),
  nguon: z.array(z.strictObject({ loai: z.enum(["repo", "worktree", "folder", "doc"]), duong_dan: z.string().min(1) })).default([]),
}));

/** Creates or updates by name. Projects missing from the file are left alone. Runs twice without change. */
export function seedProjects(ctx: Ctx, yamlPath: string) {
  if (!existsSync(yamlPath)) throw new AioError("NOT_FOUND", `Chưa có ${yamlPath}. Chép từ projects.example.yaml rồi sửa.`);
  let raw: unknown;
  try { raw = parse(readFileSync(yamlPath, "utf8")); }
  catch (e) { throw new AioError("INVALID", `projects.yaml sai cú pháp: ${(e as Error).message.split("\n")[0]}`); }
  const file = FILE.safeParse(raw ?? []);
  if (!file.success) {
    const issue = file.error.issues[0]!;
    throw new AioError("INVALID", `projects.yaml sai ở ${issue.path.join(".") || "gốc"}: ${issue.message}`);
  }
  const done = { them: [] as string[], sua: [] as string[], giu_nguyen: [] as string[] };
  for (const p of file.data) {
    const old = projectList(ctx).items.find((x) => fold(x.name) === fold(p.ten));
    const next = {
      name: p.ten, aliases: p.biet_danh, goal: p.muc_tieu ?? null, review_every_days: p.xem_lai_moi_ngay ?? null,
      label: p.nhan, sources: p.nguon.map((s) => ({ kind: s.loai, path: s.duong_dan })),
    };
    if (old) {
      const key = (x: { path: string }[]) => [...x].sort((a, b) => (a.path < b.path ? -1 : 1)).map((s) => JSON.stringify(s));
      const same = JSON.stringify([old.name, old.aliases, old.goal, old.review_every_days, old.label, key(projectSources(ctx, old.id).map(({ kind, path }) => ({ kind, path })))])
        === JSON.stringify([next.name, next.aliases, next.goal, next.review_every_days, next.label, key(next.sources)]);
      if (same) { done.giu_nguyen.push(old.name); continue; }
      projectSave(ctx, { ...next, project_id: old.id, expected_revision: old.revision });
      done.sua.push(p.ten);
    } else {
      projectSave(ctx, next);
      done.them.push(p.ten);
    }
  }
  return done;
}
