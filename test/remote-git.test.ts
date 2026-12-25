import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type GitData, type GitOp, runGit } from "../src/remote/git";
import { HostManager } from "../src/remote/host";
import { inProcess } from "./remote-fakes";

const tmp = (n: string) => mkdtempSync(join(tmpdir(), `${n}-`));
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=W", "-c", "user.email=w@x", "-c", "commit.gpgSign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A server repository with one commit on main, and a clone of it as a worker would have. */
function clone() {
  const server = tmp("server"), work = join(tmp("work"), "project");
  git(server, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("seed");
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "a.txt"), "một\n"); writeFileSync(join(seed, ".gitignore"), "node_modules/\n");
  git(seed, "add", "-A"); git(seed, "commit", "-qm", "first"); git(seed, "push", "-q", server, "main");
  git(tmpdir(), "clone", "-q", server, work);
  return { server, work, seed };
}
const push = (server: string, o: Partial<Extract<GitOp, { op: "commit-push" }>> = {}): GitOp => ({ op: "commit-push", base: "main", branch: "agentroom/g1", message: "Sửa lỗi\n\nvì sao", url: server, ...o });
const ok = async (p: ReturnType<typeof runGit>): Promise<GitData> => { const r = await p; assert.ok(r.ok, r.ok ? "" : r.error); return (r as { data: GitData }).data; };
const no = async (p: ReturnType<typeof runGit>) => { const r = await p; assert.equal(r.ok, false); return (r as { error: string }).error; };

test("git: committed, changed and new files are pushed as one commit; the worker's own branch, index and files stay as they were", async () => {
  const { server, work } = clone();
  writeFileSync(join(work, "b.txt"), "b\n"); git(work, "add", "b.txt"); git(work, "commit", "-qm", "of the worker");
  writeFileSync(join(work, "a.txt"), "hai\n"); git(work, "add", "a.txt"); writeFileSync(join(work, "a.txt"), "ba\n");
  writeFileSync(join(work, "tên có dấu.txt"), "c\n"); mkdirSync(join(work, "node_modules")); writeFileSync(join(work, "node_modules", "x"), "x");
  const before = [git(work, "rev-parse", "HEAD"), git(work, "status", "--porcelain")];

  const seen = await ok(runGit(work, { op: "status", base: "main" }));
  assert.deepEqual(seen.changes, [{ status: "M", path: "a.txt" }, { status: "A", path: "b.txt" }, { status: "A", path: "tên có dấu.txt" }]);
  assert.match(seen.stat!, /3 files changed/);
  assert.match((await ok(runGit(work, { op: "diff", base: "main", path: "a.txt" }))).diff!, /-một\n\+ba\n$/);

  const d = await ok(runGit(work, push(server)));
  assert.equal(git(server, "rev-parse", "agentroom/g1"), d.sha);
  assert.equal(git(server, "log", "--format=%an|%s", "agentroom/g1"), "AgentRoom|Sửa lỗi\nW|first");
  assert.equal(git(server, "show", "agentroom/g1:a.txt"), "ba");
  assert.deepEqual([git(work, "rev-parse", "HEAD"), git(work, "status", "--porcelain")], before);

  assert.deepEqual([(await ok(runGit(work, push(server)))).same, git(server, "rev-parse", "agentroom/g1")], [true, d.sha], "nothing new: nothing pushed");
  writeFileSync(join(work, "a.txt"), "bốn\n");
  await ok(runGit(work, push(server)));
  assert.equal(git(server, "rev-list", "--count", "main..agentroom/g1"), "2");
  assert.equal(git(server, "rev-parse", "agentroom/g1~1"), d.sha);
});

test("git: no changes means no branch; a newer main that the worker merged is not shown as its work", async () => {
  const { server, work, seed } = clone();
  const none = await ok(runGit(work, push(server)));
  assert.equal(none.sha, undefined); assert.equal(git(server, "branch", "--list", "agentroom/*"), "");
  writeFileSync(join(work, "b.txt"), "b\n"); await ok(runGit(work, push(server)));
  writeFileSync(join(seed, "main2.txt"), "m\n"); git(seed, "add", "-A"); git(seed, "commit", "-qm", "second"); git(seed, "push", "-q", server, "main");
  git(work, "fetch", "-q", "origin"); git(work, "merge", "-q", "origin/main");
  writeFileSync(join(work, "b.txt"), "bb\n"); await ok(runGit(work, push(server)));
  assert.equal(git(server, "diff", "--name-only", "main...agentroom/g1"), "b.txt");
});

test("git: a commit somebody else put on the branch is not overwritten", async () => {
  const { server, work, seed } = clone();
  writeFileSync(join(work, "b.txt"), "b\n"); await ok(runGit(work, push(server)));
  git(seed, "fetch", "-q", server, "agentroom/g1"); git(seed, "checkout", "-q", "FETCH_HEAD"); writeFileSync(join(seed, "review.txt"), "r"); git(seed, "add", "-A"); git(seed, "commit", "-qm", "review"); git(seed, "push", "-q", server, "HEAD:agentroom/g1");
  const theirs = git(server, "rev-parse", "agentroom/g1");
  writeFileSync(join(work, "b.txt"), "bb\n");
  assert.match(await no(runGit(work, push(server))), /đã có commit khác/);
  assert.equal(git(server, "rev-parse", "agentroom/g1"), theirs);
});

test("git: paths outside the repository and branches outside agentroom/ are refused", async () => {
  const { server, work } = clone();
  writeFileSync(join(work, "b.txt"), "b\n");
  for (const path of ["../../etc/passwd", "/etc/passwd", "a/../../x", "..", "C:\\x", "\\\\srv\\x", "a\0b", ""]) assert.match(await no(runGit(work, { op: "diff", path })), /trong repo/, JSON.stringify(path));
  assert.equal((await ok(runGit(work, { op: "diff", path: "--output=pwned" }))).diff, ""); assert.ok(!existsSync(join(work, "pwned")));
  for (const branch of ["main", "agentroom/", "agentroom/a/b", "agentroom/../main", "agentroom/a..b", "agentroom/x.lock", "+agentroom/x", "agentroom/x:main", "agentroom/-x"]) assert.match(await no(runGit(work, push(server, { branch }))), /agentroom\//, branch);
  for (const base of ["--all", "a..b", ""]) assert.match(await no(runGit(work, push(server, { base }))), /Tên nhánh gốc/, base);
  assert.equal(git(server, "branch", "--format=%(refname:short)"), "main");
});

test("git: files that look like they hold a key are named and not pushed, until the owner allows it", async () => {
  const { server, work } = clone();
  const key = "ghp_" + "a1B2".repeat(9);
  writeFileSync(join(work, ".env"), "A=1\n"); writeFileSync(join(work, ".env.example"), "A=\n"); writeFileSync(join(work, "tên.js"), `const t = "${key}";\n`);
  writeFileSync(join(work, "fine.css"), ".task-list-item-with-a-long-name{}\nconst token = getToken();\n");
  process.env.AR_TEST_TOKEN = "value-this-machine-was-given"; writeFileSync(join(work, "dump.txt"), "x value-this-machine-was-given x");
  try {
    assert.deepEqual((await ok(runGit(work, push(server)))).suspects?.sort(), [".env", "dump.txt", "tên.js"]);
    assert.equal(git(server, "branch", "--list", "agentroom/*"), "");
    assert.ok((await ok(runGit(work, push(server, { allowSuspects: true })))).sha);
  } finally { delete process.env.AR_TEST_TOKEN; }
});

test("git: a key that a worker committed and then deleted does not leave with the history", async () => {
  const { server, work } = clone();
  writeFileSync(join(work, "k.txt"), "ghp_" + "Zz90".repeat(9)); git(work, "add", "-A"); git(work, "commit", "-qm", "oops");
  git(work, "rm", "-q", "k.txt"); writeFileSync(join(work, "b.txt"), "b"); git(work, "add", "-A"); git(work, "commit", "-qm", "clean");
  await ok(runGit(work, push(server)));
  assert.equal(git(server, "log", "--all", "--format=%H", "--", "k.txt"), "");
});

test("git: after its work was pushed the checkout moves to the newest main; work that was not pushed stops it", async () => {
  const { server, work, seed } = clone();
  writeFileSync(join(work, "b.txt"), "b\n"); git(work, "commit", "--allow-empty", "-qm", "w"); await ok(runGit(work, push(server)));
  // Merged by the owner as one commit, with one more change on the way.
  git(seed, "fetch", "-q", server, "agentroom/g1"); git(seed, "merge", "-q", "--squash", "FETCH_HEAD"); writeFileSync(join(seed, "c.txt"), "c\n"); git(seed, "add", "-A"); git(seed, "commit", "-qm", "merged"); git(seed, "push", "-q", server, "main");
  writeFileSync(join(work, "later.txt"), "x");
  assert.match(await no(runGit(work, { op: "sync", base: "main" })), /chưa được đẩy/); assert.ok(existsSync(join(work, "later.txt")));
  await ok(runGit(work, push(server, { branch: "agentroom/g2" })));
  assert.equal((await ok(runGit(work, { op: "sync", base: "main" }))).sha, git(server, "rev-parse", "main"));
  assert.equal(git(work, "status", "--porcelain"), ""); assert.ok(!existsSync(join(work, "later.txt")), "that is on agentroom/g2 now");
  assert.deepEqual((await ok(runGit(work, { op: "status", base: "main" }))).changes, []);
});

test("git: an unfinished merge is not published", async () => {
  const { server, work, seed } = clone();
  writeFileSync(join(seed, "a.txt"), "kia\n"); git(seed, "commit", "-qam", "2"); git(seed, "push", "-q", server, "main");
  writeFileSync(join(work, "a.txt"), "này\n"); git(work, "commit", "-qam", "w"); git(work, "fetch", "-q");
  assert.throws(() => git(work, "merge", "origin/main"));
  assert.match(await no(runGit(work, push(server))), /gộp dở/);
});

test("git: the header goes to the server, not to the command line, and the worker's hooks do not run", { skip: process.platform === "win32" }, async () => {
  const { work } = clone();
  const seen: (string | undefined)[] = [];
  const s = createServer((q, r) => { seen.push(q.headers.authorization); r.writeHead(403); r.end("no"); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const hook = join(work, ".git", "hooks", "pre-push"); writeFileSync(hook, `#!/bin/sh\necho ran > ${join(work, "ran")}\n`); chmodSync(hook, 0o755);
  git(work, "config", "core.fsmonitor", `echo ran > ${join(work, "ran")}; false`);
  writeFileSync(join(work, "b.txt"), "b");
  try {
    const e = await no(runGit(work, push(`http://127.0.0.1:${(s.address() as AddressInfo).port}/r.git`, { header: "Authorization: Bearer one-push-only" })));
    assert.ok(!e.includes("one-push-only")); assert.match(e, /403/);
    assert.deepEqual(seen, ["Bearer one-push-only"]);
    assert.ok(!existsSync(join(work, "ran"))); assert.ok(!readFileSync(join(work, ".git", "config"), "utf8").includes("one-push-only"));
  } finally { s.close(); }
});

test("git: goes through the runner to the worker's folder; a missing folder is an answer, not a hang", async () => {
  const { server, work } = clone();
  writeFileSync(join(work, "b.txt"), "b");
  const m = new HostManager([{ name: "box", ssh: "dev@box", connectTimeoutSec: 15 }], { spawnerFor: () => ({ spawn: inProcess(tmp("home")).spawn }) });
  try {
    const worker = { id: "be", worktree: false };
    assert.ok((await ok(m.git({ host: "box", base: work, worker } as never, push(server)))).sha);
    assert.match(await no(m.git({ host: "box", base: join(work, "nope"), worker } as never, { op: "status" })), /không tồn tại/);
    await assert.rejects(m.git({ host: "other", base: work, worker } as never, { op: "status" }), /other/);
  } finally { m.closeAll(); }
});
