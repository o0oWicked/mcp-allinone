import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { observeRepo } from "../src/adapters/git.ts";

const root = mkdtempSync(join(tmpdir(), "aio-git-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** Git for the test fixtures only: isolated from the user's global config, hooks and signing. */
function git(dir: string, ...args: string[]): void {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { env, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
}
/** Content checks must not depend on machine speed; the time limit has its own case below. */
const look = (dir: string) => observeRepo(dir, 60_000);
function repo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-b", "main");
  return dir;
}

test("reads branch, last commit and dirty files", () => {
  const dir = repo("normal");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-m", "thêm xuất PDF");
  const clean = look(dir);
  assert.equal(clean.ok, true, clean.why);
  assert.equal(clean.branch, "main");
  assert.equal(clean.last_subject, "thêm xuất PDF");
  assert.equal(clean.dirty_files, 0);
  assert.ok(Math.abs(Date.parse(clean.last_commit_at!) - Date.now()) < 600_000);

  writeFileSync(join(dir, "a.txt"), "two\n");
  writeFileSync(join(dir, "b.txt"), "new\n");
  const dirty = look(dir);
  assert.equal(dirty.dirty_files, 2, dirty.why);
});

test("a repository without commits is readable and says so", () => {
  const r = look(repo("empty"));
  assert.equal(r.ok, true);
  assert.equal(r.last_commit_at, undefined);
  assert.match(r.why!, /chưa có commit/);
});

test("failures are reported, never thrown", () => {
  const plain = join(root, "plain");
  mkdirSync(plain);
  writeFileSync(join(root, "file.txt"), "x");
  for (const path of [plain, join(root, "missing"), join(root, "file.txt"), "relative/dir", "", "bad\0path"]) {
    const r = look(path);
    assert.equal(r.ok, false, path);
    assert.ok(r.why, path);
  }
  const late = observeRepo(repo("late"), 0);
  assert.equal(late.ok, false);
  assert.match(late.why!, /quá lâu/);
});

test("inherited GIT_DIR cannot redirect the look", () => {
  const dir = repo("target");
  process.env.GIT_DIR = join(root, "normal", ".git");
  try {
    assert.match(look(dir).why!, /chưa có commit/);
  } finally {
    delete process.env.GIT_DIR;
  }
});

test("nothing named by the repository's own config runs", () => {
  const dir = repo("hostile");
  writeFileSync(join(dir, ".gitattributes"), "*.txt filter=evil\n");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "first");
  const marker = join(root, "ran").replaceAll("\\", "/");
  git(dir, "config", "filter.evil.clean", `echo clean >> "${marker}"; cat`);
  git(dir, "config", "core.fsmonitor", `echo fsmonitor >> "${marker}"`);
  // Same content, new mtime: git has to hash the file again, which is when a clean filter runs.
  const touch = (s: number) => utimesSync(join(dir, "a.txt"), new Date(s * 1000), new Date(s * 1000));

  touch(1_000_000);
  const r = look(dir);
  assert.equal(r.ok, true, r.why);
  assert.equal(r.dirty_files, 0);
  assert.equal(existsSync(marker), false, "a repo-configured command was run");

  // Control: plain git does run it, so the check above means something.
  touch(2_000_000);
  git(dir, "status");
  assert.equal(existsSync(marker), true);
});
