/** Lower-case, strip Vietnamese marks, đ→d, collapse spaces. Used for search and name matching only. */
export const fold = (s: string): string =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("đ", "d").replace(/\s+/g, " ").trim();

/** Safe FTS5 query: every word quoted, all required. Null when nothing is searchable. */
export function ftsQuery(s: string): string | null {
  const words = fold(s).match(/[\p{L}\p{N}]+/gu);
  return words ? words.map((w) => `"${w}"`).join(" ") : null;
}

const SECRET: RegExp[] = [
  // Body limited to what a key can contain, so a header quoted in source code does not swallow the code after it.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[A-Za-z0-9+/=\s\\:,]|-(?!-))*(?:-----END [A-Z ]*PRIVATE KEY-----)?/g,
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
];
/** Three dotted runs. Anchored at the start of a run, so a long "eyJ-eyJ-…" is read once and not from every eyJ. */
const JWT = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{11,})\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const URL_AUTH = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]{0,100}:)[^\s@/]{1,200}@/gi;
const NAME = String.raw`(?:password|passwd|pwd|secret|token|(?:api|secret|access|private)[_-]?key)`;
const VALUE = String.raw`(\[đã che\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s;,"']+)`;
/** Source code, not a value: a type, a literal keyword, a call, or a read from settings. */
const CODE = /^(?:(?:string|str|number|int|bytes|boolean|bool|any|unknown|null|undefined|none|nil|true|false)\b(?![\w-])|\$?[\w.]+\(|(?:process|os|this|self|env|config|import|input|args|ctx|req|res)\.|\$\{)/i;
/** `SECRET_KEY=x`, `"DbPassword": "x"`, `Password=x;`. Names ending otherwise (`max_tokens`) are left alone. */
const ASSIGN = new RegExp(String.raw`((?<![\w-])[\w-]{0,40}?${NAME}["']?[ \t]*[:=][ \t]*)${VALUE}`, "gi");
/** "a" with any mark or none: text recognised in pictures often has "mật khẩu" with the wrong ones. */
const A = "[aàáảãạăằắẳẵặâầấẩẫậ]";
const SPOKEN = new RegExp(String.raw`((?<![\p{L}\p{N}_])(?:m${A}t[ \t]?kh${A}u|password)(?:[ \t]*[:=][ \t]*|[ \t]+(?:là|la)[ \t]+(?!(?:gì|gi|cái|của|để|một|bao)(?![\p{L}\p{N}]))))${VALUE}`, "giu");
/** Masks credentials before anything is stored or returned. Best effort. Keeps line breaks, so line numbers hold. */
export function maskSecrets(s: string): string {
  const hide = (m: string, head: string, value: string) => (CODE.test(value) ? m : head + "[đã che]");
  let out = s;
  for (const r of SECRET) out = out.replace(r, (m) => "[đã che]" + "\n".repeat(m.split("\n").length - 1));
  out = out.replace(JWT, (m, head: string) => {
    const at = head.search(/(?<![A-Za-z0-9_])eyJ/);
    return at >= 0 && head.length - at >= 11 ? head.slice(0, at) + "[đã che]" : m;
  });
  return out.replace(URL_AUTH, "$1[đã che]@").replace(ASSIGN, hide).replace(SPOKEN, hide);
}
