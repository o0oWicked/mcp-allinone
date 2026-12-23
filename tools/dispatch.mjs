#!/usr/bin/env node
// Run one brief on a command-line worker and always leave an answer behind.
//   node tools/dispatch.mjs --id W1 --worker codex --effort high --brief briefs/W1-core.md [--minutes 60]
// Exit: 0 done, 75 out of quota (hand to Sonnet), 1 failed or empty (hand to Sonnet), 2 bad usage.
import { spawn, spawnSync, execSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).join("\0").split("--").filter(Boolean).map((s) => s.split("\0").filter(Boolean)).map(([k, ...v]) => [k, v.join(" ")]));
const { id, worker, brief } = args;
if (args.read && !existsSync(args.read)) { console.error("--read folder not found"); process.exit(2); }
if (!id || !/^[\w-]+$/.test(id) || !worker || !brief || !existsSync(brief)) {
  console.error("Usage: --id ID --worker codex|gemini|cmd --brief FILE [--model M] [--effort E] [--minutes N] [--read DIR (gemini: do the job, not just review)]");
  process.exit(2);
}
const root = resolve(import.meta.dirname, "..");
const dir = join(root, "runs", id);
mkdirSync(dir, { recursive: true });
const report = join(dir, "report.md"), logPath = join(dir, "log.txt"), statusPath = join(dir, "status.json");
rmSync(report, { force: true }); rmSync(join(dir, "handoff.md"), { force: true });

const QUOTA = /usage limit|rate.?limit|quota|too many requests|\b429\b|resource.?exhausted|insufficient.{0,20}(credit|balance)|out of credits|limit (has been )?reached|try again (at|in) /i;
const npmRoot = () => execSync("npm root -g", { encoding: "utf8" }).trim();
const slash = (p) => p.replaceAll("\\", "/");
const commands = {
  codex: () => ({
    bin: process.execPath,
    argv: [join(npmRoot(), "@openai/codex/bin/codex.js"), "exec", "-m", args.model || "gpt-6.3-astra", "-c", `model_reasoning_effort=${args.effort || "medium"}`,
      // The user's ERP database tool is configured globally; switch it off for this run only.
      "-c", "mcp_servers.bravo-sql.enabled=false",
      "-s", args.sandbox || "workspace-write", "--skip-git-repo-check", "-C", root, "-o", report, "-"],
    input: readFileSync(brief, "utf8"),
  }),
  // With --read DIR it does the whole job itself: opens the user's files there, runs python in its sandbox,
  // and writes only inside runs/<id>. Without it, it stays a read-only reviewer.
  gemini: () => args.read ? ({
    bin: join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe"), cwd: dir,
    argv: ["--model", args.model || "gemini-4-carbon-high", "--mode", "accept-edits", "--sandbox", "--add-dir", resolve(args.read), "--settings",
      JSON.stringify({ permissions: {
        allow: [`read_file(${slash(resolve(args.read))})`, `read_file(${slash(resolve(brief))})`, `read_file(${slash(dir)})`, `write_file(${slash(dir)})`, "command(python)"],
        deny: [`write_file(${slash(resolve(args.read))})`, "mcp(*)", "read_url(*)", "execute_url(*)"],
      } }), "-p", `Read ${resolve(brief)} and carry it out. Your final message is the report it asks for.`],
    input: "", stdoutIsReport: true,
  }) : ({
    bin: join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe"),
    // Read-only reviewer: no MCP (ERP tools are configured globally), no commands, no writes, no web.
    argv: ["--model", args.model || "gemini-4-carbon-high", "--mode", "plan", "--settings",
      JSON.stringify({ permissions: { deny: ["mcp(*)", "command(*)", "write_file(*)", "read_url(*)", "execute_url(*)"] } }), "-p", `Read ${resolve(brief)} and carry it out. Your final message is the report it asks for.`],
    input: "", stdoutIsReport: true,
  }),
  // For the self-test: runs `node <model>`.
  cmd: () => ({ bin: process.execPath, argv: [args.model], input: readFileSync(brief, "utf8"), stdoutIsReport: true }),
};
if (!commands[worker]) { console.error(`Unknown worker ${worker}`); process.exit(2); }

const files = () => {
  const out = new Map();
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (["node_modules", "runs", "references", "data", ".git"].includes(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else if (e.isFile()) { try { out.set(relative(root, p), statSync(p).mtimeMs); } catch {} }
    }
  };
  walk(root);
  return out;
};

const started = Date.now(), before = files();
const save = (s) => writeFileSync(statusPath, JSON.stringify({ id, worker, model: args.model, effort: args.effort, brief, started: new Date(started).toISOString(), ...s }, null, 2));
save({ state: "running" });

const finish = (code, timedOut, spawnError) => {
  const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const text = existsSync(report) ? readFileSync(report, "utf8").trim() : "";
  const tail = log.slice(-3000);
  // Quota words only count when the run also failed; a worker may legitimately write about limits.
  const bad = code !== 0 || !text || timedOut || spawnError;
  const state = !bad ? "done" : QUOTA.test(spawnError ? "" : tail) ? "quota" : timedOut ? "timeout" : spawnError ? "not_available" : text ? "failed" : "empty";
  const changed = [...files()].filter(([p, t]) => before.get(p) !== t).map(([p]) => p);
  const next = state === "done" ? "review" : "sonnet";
  save({ state, exit: code, minutes: +((Date.now() - started) / 60000).toFixed(1), next, changed_during_run: changed, error: spawnError });
  if (next === "sonnet") {
    writeFileSync(join(dir, "handoff.md"), [
      `# Handoff ${id}: ${worker} stopped (${state})`, "",
      `Carry out \`${brief}\` from where it stopped. Do not start over: read the files below first, keep what is right, finish the rest, run the tests.`, "",
      "Files changed while it ran (some may belong to other workers; yours are listed in the brief):", ...changed.map((c) => `- ${c}`), "",
      ...(text ? ["Its last message:", "", text] : ["It left no report."]),
    ].join("\n"));
  }
  console.log(`[${id}] ${worker} ${state} exit=${code} next=${next} report=${relative(root, next === "sonnet" ? join(dir, "handoff.md") : report)}`);
  if (state !== "done") console.log(tail.split("\n").slice(-6).join("\n"));
  process.exit(state === "done" ? 0 : state === "quota" ? 75 : 1);
};

const c = commands[worker]();
const out = createWriteStream(logPath);
const child = spawn(c.bin, c.argv, { cwd: c.cwd ?? root, windowsHide: true });
let ended = false, timedOut = false, reportText = "";
const end = (code, err) => { if (ended) return; ended = true; clearTimeout(timer); if (c.stdoutIsReport && reportText.trim()) writeFileSync(report, reportText); out.end(() => finish(code, timedOut, err)); };
const timer = setTimeout(() => { timedOut = true; spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"]); }, Number(args.minutes || 60) * 60000);
child.stdout.on("data", (d) => { out.write(d); if (c.stdoutIsReport) reportText += d; });
child.stderr.on("data", (d) => out.write(d));
child.on("error", (e) => end(-1, e.message));
child.on("close", (code) => end(code ?? -1));
child.stdin.on("error", () => {});
child.stdin.end(c.input);
