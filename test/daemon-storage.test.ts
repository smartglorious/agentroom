import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The daemon is one bundled file; SQLite brings a native part that it finds relative to its own package folder.
// Bundling it in made every SQLite mode fall back to `legacy`, which no test of the source could show.
test("daemon: the bundled file can open SQLite (storageMode verify)", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ar-daemon-sql-")), home = join(dir, "home"), root = join(dir, "p");
  mkdirSync(join(home, ".agentroom"), { recursive: true });
  mkdirSync(join(root, ".agentroom"), { recursive: true });
  writeFileSync(join(home, ".agentroom", "daemon.json"), JSON.stringify({ settings: { storageMode: "verify", planPollMinutes: 0 } }));
  writeFileSync(join(root, ".agentroom", "workers.yaml"), "accounts:\n  c: { provider: claude }\nworkers:\n  - { id: lead, name: Lan, role: Lead, account: c, coordinator: true }\n");
  const p = spawn(process.execPath, [join(__dirname, "daemon.mjs"), "run", "--root", root], { env: { ...process.env, HOME: home, USERPROFILE: home } });
  let out = "";
  try {
    await new Promise<void>((resolve, reject) => {
      const on = (d: Buffer) => { out += d; if (/1 worker/.test(out)) resolve(); };
      p.stdout.on("data", on); p.stderr.on("data", on);
      p.on("exit", (code) => reject(new Error(`exit ${code}: ${out}`)));
    });
  } finally {
    p.removeAllListeners("exit");
    const gone = new Promise((r) => p.once("exit", r));
    p.kill(); await gone;
  }
  assert.doesNotMatch(out, /using legacy files/);
  assert.ok(existsSync(join(root, ".agentroom", "state", "agentroom.db")) || existsSync(join(root, ".agentroom", "agentroom.db")), out);
});
