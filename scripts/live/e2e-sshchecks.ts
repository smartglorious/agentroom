// Acceptance checks over REAL ssh with the REAL runner bundle (`scripts/live/ssh-sandbox.sh up`, then `npm run test:ssh`). The model is scripted: no quota.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostManager } from "../../src/remote/host";
import { RemoteAdapter } from "../../src/adapters/remote";
import { parseConfig } from "../../src/core/config";
import { Fake, idle, makeRoom } from "../../test/helpers";

let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!ok) failed++; };
const repo = mkdtempSync(join(tmpdir(), "checks-remote-"));
const git = (...a: string[]) => execFileSync("git", a, { cwd: repo });
git("init", "-q", "-b", "main"); git("config", "user.email", "t@t"); git("config", "user.name", "t");
writeFileSync(join(repo, "a"), ""); git("add", "."); git("commit", "-qm", "init");
execFileSync("sh", ["scripts/live/ssh-sandbox.sh", "trust"]);

const config = parseConfig(`hosts: { box: { ssh: "${process.env.USER ?? "root"}@127.0.0.1", port: 2222, identityFile: /tmp/agentroom-ssh/id_ed25519, repo: ${repo} } }
accounts: { r: { provider: claude, host: box } }
workers: [{ id: be, name: Minh, role: Dev, account: r, worktree: true }]
`);
const manager = new HostManager(config.hosts, { runner: readFileSync("dist/runner.mjs") });
const marker = join(repo, "pid");
const { room } = makeRoom(new Fake(() => "[NOOP]"), { config, remote: Object.assign(new RemoteAdapter(manager), { runTurn: async () => ({ text: "[NOOP]" }) }),
  checks: () => ({
    ok: { command: ["sh", "-c", "echo \"$SSH_CONNECTION\" | grep -q 127.0.0.1 && pwd && test -f ok"], timeoutSec: 20 },
    hang: { command: ["sh", "-c", `echo $$ > ${marker}; sleep 300`], timeoutSec: 60 },
  }) });
const t = room.createTask("user", { title: "x", assignee: "be", checks: ["ok"] });
await idle(room);
const wt = join(repo, ".agentroom", "worktrees", "be");
const first = await room.finishTask("be", t.id, "xong");
check("fails on the host, in the worker's worktree, inside the ssh session", !first.done && first.text.includes(wt), first.done ? "done" : first.text.replace(/\n/g, " | "));
writeFileSync(join(wt, "ok"), "");
check("passes on the host → done", (await room.finishTask("be", t.id, "xong")).done);

const t2 = room.createTask("user", { title: "y", assignee: "be", checks: ["hang"] });
await idle(room);
const running = room.finishTask("be", t2.id, "xong").then(() => "settled", (e: Error) => e.message);
for (let i = 0; i < 100 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
const pid = readFileSync(marker, "utf8").trim();
room.stop("be");
check("stopping the worker stops the check", /bị dừng/.test(await running));
await new Promise((r) => setTimeout(r, 300));
const state = existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1][0] : "gone";
check("its process is gone on the host", ["gone", "Z", "X"].includes(state), state);
manager.closeAll();
process.exit(failed ? 1 : 0);
