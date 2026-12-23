export type ErrorCode =
  | "NOT_FOUND" | "INVALID" | "STALE_REVISION" | "OP_ID_REUSED" | "FORBIDDEN"
  | "BAD_TRANSITION" | "AMBIGUOUS" | "OUTSIDE_WORKSPACE" | "SECRET_FILE" | "TOO_LARGE";

/** Every expected failure is an AioError. `message` is Vietnamese and says what to do next. */
export class AioError extends Error {
  readonly code: ErrorCode;
  readonly detail: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "AioError";
    this.code = code;
    this.detail = detail;
  }
}
