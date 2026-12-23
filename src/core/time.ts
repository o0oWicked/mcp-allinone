import { AioError } from "./errors.ts";
/** Vietnam has no daylight saving: a fixed +07:00 is exact. */
const VN = 7 * 3600_000;
export const DAY = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

export const iso = (ms: number): string => new Date(ms).toISOString();
/** Calendar day in Vietnam, YYYY-MM-DD. */
export const vnDay = (ms: number): string => new Date(ms + VN).toISOString().slice(0, 10);
export const vnDayStart = (day: string): number => Date.parse(`${day}T00:00:00+07:00`);

/**
 * Normalises a date or time from a client. A bare date stays a bare date (whole day, Vietnam).
 * A time without zone is Vietnam time. Everything else becomes UTC ISO. Impossible dates throw.
 */
export function parseWhen(s: string): string {
  const bad = () => new AioError("INVALID", `Không hiểu thời gian "${s}". Dùng YYYY-MM-DD hoặc YYYY-MM-DDTHH:mm (giờ Việt Nam).`);
  const day = s.slice(0, 10);
  if (!DATE.test(day)) throw bad();
  const d = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(d) || new Date(d).toISOString().slice(0, 10) !== day) throw bad();
  if (DATE.test(s)) return s;
  const ms = LOCAL.test(s) ? Date.parse(`${s}+07:00`) : ZONED.test(s) ? Date.parse(s) : NaN;
  if (Number.isNaN(ms)) throw bad();
  return iso(ms);
}
/** Instant a stored value starts to apply; for a bare date, its first moment in Vietnam. */
export const whenStart = (s: string): number => (DATE.test(s) ? vnDayStart(s) : Date.parse(s));
/** Instant after which a deadline is overdue; for a bare date, the end of that day in Vietnam. */
export const whenEnd = (s: string): number => (DATE.test(s) ? vnDayStart(s) + DAY - 1 : Date.parse(s));
const DOW = ["Chủ nhật", "thứ Hai", "thứ Ba", "thứ Tư", "thứ Năm", "thứ Sáu", "thứ Bảy"];
/** "14h thứ Năm, 24/12" or "thứ Năm, 24/12"; the year is added when it differs from `now`. */
export function sayWhen(s: string, now: number): string {
  const v = new Date(whenStart(s) + VN);
  const p = (n: number) => String(n).padStart(2, "0");
  const y = v.getUTCFullYear() === new Date(now + VN).getUTCFullYear() ? "" : `/${v.getUTCFullYear()}`;
  const day = `${DOW[v.getUTCDay()]}, ${p(v.getUTCDate())}/${p(v.getUTCMonth() + 1)}${y}`;
  if (DATE.test(s)) return day;
  const m = v.getUTCMinutes();
  return `${v.getUTCHours()}h${m ? p(m) : ""} ${day}`;
}
