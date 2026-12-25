import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/**
 * What the hub can ask about a worker's checkout, and the one way its work leaves the machine. `base` is a branch of `origin`: the
 * work is everything that differs from where the checkout left it, committed or not. Without it, what differs from HEAD.
 */
export type GitOp =
  | { op: "status"; base?: string }
  | { op: "diff"; base?: string; path?: string }
  /** Moves the checkout to the newest `base`. Refused while it holds anything that was never pushed. */
  | { op: "sync"; base: string }
  | {
      op: "commit-push";
      base: string;
      /** Always under `agentroom/`. */
      branch: string;
      message: string;
      /** Where to push, and the header that allows it. The header is in no file and no command line. */
      url: string;
      header?: string;
      /** The owner has seen the list in `suspects` and wants it pushed anyway. */
      allowSuspects?: boolean;
    };

export interface GitChange { status: string; path: string }
export interface GitData {
  changes?: GitChange[];
  /** Number of changed files, also when `changes` is cut. */
  total?: number;
  /** "3 files changed, 10 insertions(+)" */
  stat?: string;
  diff?: string;
  cut?: boolean;
  /** Commit that is now on the branch. */
  sha?: string;
  /** The branch already had exactly this. */
  same?: boolean;
  /** Not pushed: these files look like they hold a password or a key. */
  suspects?: string[];
}
export type GitResult = { ok: true; data: GitData } | { ok: false; error: string };

const MAX_LIST = 300, MAX_DIFF = 200_000, MAX_OUTPUT = 64 * 1024 * 1024;
const BRANCH = /^agentroom\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const BASE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;
const AUTHOR = { GIT_AUTHOR_NAME: "AgentRoom", GIT_AUTHOR_EMAIL: "agentroom@localhost", GIT_COMMITTER_NAME: "AgentRoom", GIT_COMMITTER_EMAIL: "agentroom@localhost" };
/** The checkout is the worker's: its hooks and helper programs do not run while a push is allowed. */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", "-c", "core.quotePath=false"];

const SECRET_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$|dist$)[^/]+)?|\.netrc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|p12|pfx|key|keystore|jks))$/i;
const SECRET_TEXT = /\bsk-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bglpat-[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[A-Za-z0-9_-]{30,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

type Run = (args: string[], o?: { input?: string; env?: NodeJS.ProcessEnv; timeout?: number }) => Promise<string>;

const runner = (cwd: string): Run => (args, o = {}) => new Promise((done, fail) => {
  const child = execFile("git", [...SAFE, ...args], {
    cwd, maxBuffer: MAX_OUTPUT, timeout: o.timeout ?? 120_000, windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1", LC_ALL: "C", ...o.env },
  }, (e, out, err) => (e ? fail(Object.assign(e, { stderr: String(err) })) : done(out)));
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(o.input ?? "");
});

export async function runGit(cwd: string, op: GitOp): Promise<GitResult> {
  const git = runner(cwd);
  try {
    if (op.base !== undefined && (!BASE.test(op.base) || op.base.includes(".."))) throw new Error("Tên nhánh gốc không hợp lệ");
    if (op.op === "diff" && op.path !== undefined) checkPath(op.path);
    if (op.op === "commit-push" && (!BRANCH.test(op.branch) || op.branch.includes("..") || op.branch.endsWith(".lock") || op.branch.endsWith("."))) throw new Error("Chỉ đẩy được lên nhánh agentroom/<tên>");
    const from = (await git(op.base ? ["merge-base", "HEAD", `refs/remotes/origin/${op.base}`] : ["rev-parse", "--verify", "HEAD"])).trim();
    const tree = await snapshot(git, cwd);
    if (op.op === "sync") return { ok: true, data: await sync(git, op.base, from, tree) };
    if (op.op === "diff") {
      const diff = await git([...DIFF, "-p", from, tree, "--", ...(op.path === undefined ? [] : [op.path])]);
      return { ok: true, data: { diff: diff.slice(0, MAX_DIFF), ...(diff.length > MAX_DIFF ? { cut: true } : {}) } };
    }
    const all = parseStatus(await git([...DIFF, "--name-status", "-z", from, tree]));
    const data: GitData = { changes: all.slice(0, MAX_LIST), total: all.length, stat: (await git([...DIFF, "--shortstat", from, tree])).trim() };
    if (op.op === "status") return { ok: true, data };
    return { ok: true, data: { ...data, ...(await publish(git, op, from, tree, all)) } };
  } catch (e) { return { ok: false, error: explain(e) }; }
}

const DIFF = ["diff-tree", "-r", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];

/** The checkout as a tree object, new files included and ignored ones not, without touching the worker's own index. */
async function snapshot(git: Run, cwd: string): Promise<string> {
  if ((await git(["ls-files", "-u"])).trim()) throw new Error("Thư mục đang gộp dở (còn xung đột), chưa lấy thay đổi được");
  const dir = mkdtempSync(join(tmpdir(), "ar-git-"));
  try {
    const own = resolve(cwd, (await git(["rev-parse", "--git-path", "index"])).trim());
    const index = join(dir, "index");
    // Starting from the worker's index spares hashing every file again.
    if (existsSync(own)) copyFileSync(own, index);
    const env = { GIT_INDEX_FILE: index };
    const top = (await git(["rev-parse", "--show-toplevel"])).trim();
    await git(["-C", top, "add", "-A"], { env });
    return (await git(["write-tree"], { env })).trim();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * One commit with the state of the checkout on top of what this branch already had. The worker's commits stay on its machine: they can
 * carry a file that was deleted later, or somebody else's name.
 */
async function publish(git: Run, op: Extract<GitOp, { op: "commit-push" }>, from: string, tree: string, changes: GitChange[]): Promise<GitData> {
  const ref = `refs/agentroom/pushed/${op.branch.slice("agentroom/".length)}`;
  const tip = (await git(["rev-parse", "--verify", "-q", `${ref}^{commit}`]).catch(() => "")).trim();
  if (tip && (await git(["rev-parse", `${tip}^{tree}`])).trim() === tree) return { sha: tip, same: true };
  if (!tip && !changes.length) return {};
  if (!op.allowSuspects) {
    const suspects = await findSuspects(git, tip || from, tree);
    if (suspects.length) return { suspects };
  }
  const parents = !tip ? [from] : await git(["merge-base", "--is-ancestor", from, tip]).then(() => [tip], () => [tip, from]);
  const sha = (await git(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { input: op.message, env: AUTHOR })).trim();
  // Replaces whatever git settings came with this process's environment, so only this header is sent.
  const auth = op.header ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: op.header } : { GIT_CONFIG_COUNT: "0" };
  await git(["push", "--no-verify", "--quiet", op.url, `${sha}:refs/heads/${op.branch}`], { env: auth, timeout: 600_000 });
  await git(["update-ref", ref, sha]);
  return { sha };
}

async function sync(git: Run, base: string, from: string, tree: string): Promise<GitData> {
  const treeOf = async (c: string) => (await git(["rev-parse", `${c}^{tree}`])).trim();
  const pushed = (await git(["for-each-ref", "--format=%(objectname)", "refs/agentroom/pushed"])).split("\n").filter(Boolean);
  let saved = (await treeOf(from)) === tree;
  for (const c of pushed) saved ||= (await treeOf(c)) === tree;
  if (!saved) throw new Error("Còn thay đổi chưa được đẩy lên, nên chưa chuyển sang bản mới");
  await git(["fetch", "--quiet", "origin"], { timeout: 600_000 });
  // New files count as tracked first, so those that are not in the new version go away with the rest.
  const top = (await git(["rev-parse", "--show-toplevel"])).trim();
  await git(["-C", top, "add", "-A"]);
  await git(["-C", top, "checkout", "--quiet", "--force", "-B", base, `refs/remotes/origin/${base}`]);
  return { sha: (await git(["rev-parse", "HEAD"])).trim() };
}

/** Files that may hold a password or a key. Finds the usual shapes only. */
async function findSuspects(git: Run, from: string, tree: string): Promise<string[]> {
  const found = new Set<string>();
  // What this machine itself was given, whatever it looks like.
  const own = Object.entries(process.env).filter(([k, v]) => /TOKEN|SECRET|PASSWORD|API_?KEY/i.test(k) && v && v.length >= 16).map(([, v]) => v!);
  const changed = parseStatus(await git([...DIFF, "--name-status", "-z", "--diff-filter=d", from, tree])).map((c) => c.path);
  for (const p of changed) if (SECRET_FILE.test(p)) found.add(p);
  let file = "";
  for (const line of (await git([...DIFF, "-p", "--text", "-U0", from, tree])).split("\n")) {
    if (line.startsWith("+++ ")) file = line.slice(4).replace(/^"?b\//, "").replace(/["\t]+$/, "");
    else if (line.startsWith("+") && (SECRET_TEXT.test(line) || own.some((v) => line.includes(v)))) found.add(file);
  }
  return [...found].slice(0, 50);
}

function parseStatus(z: string): GitChange[] {
  const f = z.split("\0"), out: GitChange[] = [];
  for (let i = 0; i + 1 < f.length; i += 2) out.push({ status: f[i], path: f[i + 1] });
  return out;
}

function checkPath(path: string) {
  if (!path || path.includes("\0") || isAbsolute(path) || /^[A-Za-z]:|^[\\/]/.test(path) || path.split(/[\\/]/).includes("..")) throw new Error("Đường dẫn phải nằm trong repo");
}

function explain(e: unknown): string {
  const x = e as Error & { stderr?: string; killed?: boolean; code?: unknown };
  if (x.stderr === undefined) return x.message;
  if (x.code === "ENOENT") return "Không có chương trình git trên máy này";
  if (x.killed) return "git chạy quá lâu nên đã bị dừng";
  if (/non-fast-forward|fetch first|\[rejected\]/.test(x.stderr)) return "Nhánh trên máy chủ git đã có commit khác mà worker chưa có, nên không ghi đè";
  if (/without `?workflows?`? permission/.test(x.stderr)) return "GitHub không cho AgentRoom sửa file trong .github/workflows. Bỏ thay đổi đó, hoặc tự đưa lên";
  const line = x.stderr.split("\n").map((l) => l.trim()).filter((l) => /^(remote: (?=\S)|fatal:|error:)/.test(l)).slice(0, 3).join(" | ") || x.stderr.trim().split("\n").at(-1) || "lỗi không rõ";
  return `git: ${line.replace(/(\w+:\/\/)[^/\s@]*@/g, "$1").slice(0, 400)}`;
}
