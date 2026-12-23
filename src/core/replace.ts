import { renameSync } from "node:fs";

const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Moves a finished temporary file over the real one. Windows refuses while a virus scanner holds either, so wait briefly. */
export function replaceFile(temp: string, path: string) {
  for (let tries = 0; ; tries++) {
    try { return renameSync(temp, path); }
    catch (e) {
      if (tries === 6 || !BUSY.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** tries);
    }
  }
}
