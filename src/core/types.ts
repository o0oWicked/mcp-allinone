import type { DatabaseSync } from "node:sqlite";

/** Data label, lowest to highest. Derived data keeps the highest label of its inputs. */
export const LABELS = ["cong_khai", "ca_nhan", "noi_bo", "khach_hang"] as const;
export type Label = (typeof LABELS)[number];

export const SAID_BY = ["anh", "nguon", "ai"] as const;
export type SaidBy = (typeof SAID_BY)[number];

export const WORK_STATUSES = ["ung_vien", "mo", "dang_lam", "dang_cho", "xong", "huy"] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];
export const PACKS = ["chung", "soan_thao", "code", "erp", "viet_truyen"] as const;
export type Pack = (typeof PACKS)[number];
export const RISKS = ["R0", "R1", "R2", "R3"] as const;
export type Risk = (typeof RISKS)[number];

export const MEMORY_KINDS = ["quyet_dinh", "su_that", "so_thich", "cach_lam", "bai_hoc"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export const MEMORY_STATUSES = ["hieu_luc", "ung_vien", "xung_dot", "bi_thay", "thu_hoi"] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export interface ClientInfo {
  /** e.g. "claude-code", "codex-cli", "chatgpt" */
  name: string;
  /** Client conversation id when a hook supplied it, else null. */
  sessionId: string | null;
  /** Highest label this client may receive. */
  maxLabel: Label;
}

export const PLACE_ROLES = ["nguon", "mau", "dang_lam", "ket_qua", "luu_tru", "ma_nguon", "may_sinh", "tam"] as const;
/** thang: any change. them: new files only. nhan: only takes files moved in. lenh: only a command changes it. */
export const WRITE_MODES = ["thang", "them", "nhan", "lenh", "khong"] as const;
/** What one path is for. It covers everything below it until a nearer card. */
export interface Card {
  path: string; vai_tro: (typeof PLACE_ROLES)[number]; sua: (typeof WRITE_MODES)[number]; chua: string;
  dung_khi?: string | undefined; loi_di?: string | undefined; doc_truoc?: string[] | undefined;
  xong_chay?: string[] | undefined; skill?: string[] | undefined;
}
export interface FolderMap {
  chua?: string | undefined; dung_khi?: string | undefined; phan_hanh?: Pack[] | undefined; skill: string[];
  dat_ten?: string | undefined; doc_truoc: string[]; phai_hoi?: string | undefined; vai?: string | undefined;
  /** Commands only the user runs. */
  chi_nguoi_dung: string[];
  lenh: Record<string, string>;
  the: Card[];
}
export interface Compartment {
  duong_dan: string;
  chua: string;
  dung_khi?: string;
  vai_tro: (typeof PLACE_ROLES)[number];
}

/** doc: read. sua: create and change files. chay: run commands and coding workers. mang: those may use the network. */
export const RIGHTS = ["doc", "sua", "chay", "mang"] as const;
export type Right = (typeof RIGHTS)[number];

export interface Workspace {
  name: string;
  path: string;
  rights: Right[];
  label: Label;
  /** Reference only: the user locked it, or it is an ERP folder. No right but doc ever holds. */
  locked?: boolean;
  /** Names or paths left out of every listing, search and read. */
  hidden?: string[];
  /** Other declared folders that overlap this one and are locked or hide names. Those hold here too. */
  fences?: { name: string; path: string; locked: boolean; hidden: string[] }[];
  chua?: string | undefined;
  dung_khi?: string | undefined;
  phan_hanh?: Pack[] | undefined;
  ngan?: Compartment[];
  map?: FolderMap;
  /** Why the map of this folder cannot be used. Writing and running wait until it is repaired. */
  mapError?: string;
}

/** Passed as the first argument to every core function. No globals, no hidden clock. */
export interface Ctx {
  db: DatabaseSync;
  now: () => number;
  client: ClientInfo;
  workspaces: Workspace[];
  /** Memory inputs of the current synchronous mutation, including nested ledger writes. */
  basedOn?: readonly string[];
}

export interface Work {
  id: string; title: string; goal: string; status: WorkStatus; risk: Risk; packs: Pack[];
  project_id: string | null; holder: string | null; next_step: string | null;
  waiting_for: string | null; due_at: string | null; review_at: string | null;
  label: Label; req_version: number; revision: number;
  created_at: string; updated_at: string; closed_at: string | null;
}
export interface Criterion {
  id: string; work_id: string; text: string; status: "chua_kiem" | "dat" | "truot";
  evidence: string | null; req_version: number;
}
export interface Memory {
  id: string; kind: MemoryKind; body: string; reason: string | null; condition: string | null;
  scope_pack: Pack | null; scope_project: string | null; scope_work: string | null;
  said_by: SaidBy; quote: string | null; prompt_id: string | null;
  status: MemoryStatus; label: Label; revision: number;
  created_at: string; updated_at: string; verified_at: string | null;
}
export interface Project {
  id: string; name: string; aliases: string[]; status: "hoat_dong" | "tam_gac" | "luu_tru";
  goal: string | null; review_every_days: number | null; label: Label; revision: number;
  created_at: string; updated_at: string;
}
export interface Note {
  id: string; raw: string; client: string; work_id: string | null; project_id: string | null;
  status: "hop_thu" | "da_gan" | "hoan_tac"; label: Label; created_at: string;
}
export interface Reminder {
  id: string; work_id: string | null; note_id: string | null; text: string; remind_at: string;
  app: string | null; status: "da_nho" | "da_dat" | "huy"; created_at: string;
}
/** Any result that hid something must say so. */
export interface Coverage { omitted_count: number; omitted_reason: string[]; next?: string }
