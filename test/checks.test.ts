import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checksFor, liveChecks, nextLevel, parseChecks, runCheck } from "../src/core/checks";

const node = (code: string, timeoutSec = 20) => ({ command: [process.execPath, "-e", code], timeoutSec });
const live = () => new AbortController().signal;

test("checks: only named argument lists with sane limits are accepted", () => {
  assert.deepEqual(parseChecks({ test: { command: ["npm", "test"] } }), { test: { command: ["npm", "test"], timeoutSec: 300 } });
  assert.deepEqual(parseChecks(undefined), {});
  for (const bad of [{ test: { command: "npm test" } }, { test: { command: [] } }, { "Bad name": { command: ["x"] } }, { t: { command: ["x"], timeoutSec: 0 } }, { t: { command: ["x"], shell: true } }]) {
    assert.throws(() => parseChecks(bad), JSON.stringify(bad));
  }
});

test("checks: a project only gets the checks declared for its own folder", () => {
  const all = { "/work/a": { test: { command: ["x"] } } };
  assert.deepEqual(Object.keys(checksFor(all, "/work/a/")), ["test"]);
  assert.deepEqual(checksFor(all, "/work/b"), {});
  assert.deepEqual(checksFor(undefined, "/work/a"), {});
});

test("checks: exit code decides, output is kept, colours and secrets are not", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ar-check-"));
  assert.equal((await runCheck("t", node("process.exit(0)"), cwd, live())).status, "passed");
  const bad = await runCheck("t", node("console.log('\\u001b[31mred\\u001b[0m '+process.cwd()); console.error('sk-ant-api03-'+'a'.repeat(40)); process.exit(3)"), cwd, live());
  assert.equal(bad.status, "failed");
  assert.equal(bad.exitCode, 3);
  assert.match(bad.output, /^red .*ar-check-/);
  assert.ok(!bad.output.includes("aaaaaaaaaaaaaaaa"), "secret removed");
  assert.equal((await runCheck("t", { command: ["agentroom-no-such-program"], timeoutSec: 5 }, cwd, live())).status, process.platform === "win32" ? "failed" : "unavailable");
});

test("checks: arguments reach the program untouched (no shell)", { skip: process.platform === "win32" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ar-check-"));
  const r = await runCheck("t", { command: [process.execPath, "-e", "console.log(process.argv[1])", "$(touch pwned); `id`"], timeoutSec: 20 }, cwd, live());
  assert.equal(r.output, "$(touch pwned); `id`");
  assert.ok(!existsSync(join(cwd, "pwned")));
});

test("checks: the room's own variables are not passed on", async () => {
  process.env.AGENTROOM_TELEGRAM_TOKEN = "t";
  const r = await runCheck("t", node("process.exit(process.env.AGENTROOM_TELEGRAM_TOKEN ? 1 : 0)"), tmpdir(), live());
  delete process.env.AGENTROOM_TELEGRAM_TOKEN;
  assert.equal(r.status, "passed");
});

test("checks: a hanging check is stopped together with its children", { skip: process.platform === "win32" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ar-check-"));
  const r = await runCheck("t", node("const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)']);require('fs').writeFileSync('pid',String(c.pid));setInterval(()=>{},1e3)", 1), cwd, live());
  assert.equal(r.status, "timeout");
  const pid = Number(readFileSync(join(cwd, "pid"), "utf8"));
  await new Promise((f) => setTimeout(f, 100));
  // A killed child may linger as a zombie until init reaps it; it must not be running.
  const state = existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1][0] : "gone";
  assert.ok(["gone", "Z", "X"].includes(state), state);
});

test("checks: a check that leaves a background process behind still ends", { skip: process.platform === "win32" }, async () => {
  const t = Date.now();
  const r = await runCheck("t", node("require('child_process').spawn('sleep',['30'],{stdio:'inherit'}).unref();process.exit(0)"), tmpdir(), live());
  assert.equal(r.status, "passed");
  assert.ok(Date.now() - t < 10_000);
});

test("checks: aborting stops the check and is not a failure", async () => {
  const a = new AbortController();
  const p = runCheck("t", node("setInterval(()=>{},1e3)"), tmpdir(), a.signal);
  setTimeout(() => a.abort(), 100);
  assert.equal((await p).status, "aborted");
  assert.equal((await runCheck("t", node(""), tmpdir(), a.signal)).status, "aborted");
});

test("checks: the ladder skips levels that would change nothing", () => {
  const w = { model: "m", levels: { low: { model: "s", effort: "low" as const }, mid: { model: "s", effort: "low" as const }, high: { model: "b" } } };
  assert.equal(nextLevel(w, "low"), "high");
  assert.equal(nextLevel(w, "high"), undefined);
  assert.equal(nextLevel(w, undefined), undefined);
  assert.equal(nextLevel({ model: "m" }, "low"), undefined);
  assert.equal(nextLevel({ model: "m", levels: { low: {}, high: { effort: "high" } } }, "low"), "high");
});

test("checks: a declaration that cannot be read counts as none and is reported once", () => {
  let raw: unknown = { "/p": { test: { command: "npm test" } } };
  const seen: string[] = [];
  const get = liveChecks(() => raw, "/p", (m) => seen.push(m));
  assert.deepEqual([get(), get()], [{}, {}]);
  assert.equal(seen.length, 1);
  raw = { "/p": { test: { command: ["x"] } } };
  assert.deepEqual(Object.keys(get()), ["test"], "read live");
});

test("checks: the setting is machine-scoped, so a workspace cannot declare commands", () => {
  const p = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));
  assert.equal(p.contributes.configuration.properties["agentroom.checks"].scope, "machine");
});
