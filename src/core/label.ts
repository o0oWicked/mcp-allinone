import { LABELS, type ClientInfo, type Label } from "./types.ts";
export const labelRank = (l: Label): number => LABELS.indexOf(l);
export const maxLabel = (...ls: Label[]): Label =>
  ls.reduce((a, b) => (labelRank(b) > labelRank(a) ? b : a), "cong_khai");
export const canSee = (c: ClientInfo, l: Label): boolean => labelRank(l) <= labelRank(c.maxLabel);
