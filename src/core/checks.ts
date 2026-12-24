import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { z } from "zod";
import { redactSecrets } from "./memory";
import { LevelSetting, TASK_LEVELS, TaskLevel, Worker } from "./types";

/**
 * Named acceptance checks. The commands live on the owner's machine (VS Code user settings or ~/.agentroom/daemon.json), never in
 * the repo: a worker can only pick a check by name, so neither an agent nor a cloned repo can make the room run a command.
 */
export interface CheckDef { command: string[]; timeoutSec: number }
export type CheckDefs = Record<string, CheckDef>;

export interface CheckResult {
  name: string;
  /** `unavailable`: the command could not be started, which says nothing about the work. */
  status: "passed" | "failed" | "timeout" | "unavailable" | "aborted";
  exitCode?: number;
  ms: number;
  /** Tail of stdout and stderr together, without colours or secrets. */
  output: string;
}

/** What the room keeps about a task that has checks. */
export interface TaskCheckState {
  names: string[];
  /** Failures at the current level. */
  fails: number;
  /** The question the owner has to answer (message id), once every level has failed. */
  question?: string;
  /** Waiting for the owner: complete_task is refused. */
  hold?: boolean;
  /** Running in the background after its turn ended. */
  running?: boolean;
}

export const FAILS_PER_LEVEL = 2;
export const MAX_CHECKS_PER_TASK = 5;
const OUTPUT_CHARS = 3000;

const DefsSchema = z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/), z.object({
  command: z.array(z.string().refine((s) => !s.includes("\0"))).min(1).max(50).refine((c) => c[0].trim().length > 0),
  timeoutSec: z.number().int().min(1).max(1800).default(300),
}).strict());

export function parseChecks(raw: unknown): CheckDefs { return DefsSchema.parse(raw ?? {}); }

/** The checks of one project out of a map keyed by project folder. */
export function checksFor(all: unknown, root: string, platform: NodeJS.Platform = process.platform): CheckDefs {
  if (!all || typeof all !== "object") return {};
  const norm = (p: string) => { const r = resolve(p); return platform === "win32" ? r.toLowerCase() : r; };
  const hit = Object.entries(all).find(([folder]) => norm(folder) === norm(root));
  return parseChecks(hit?.[1]);
}

/** The same, for a running room: a declaration that cannot be read counts as none (nothing passes), and is reported once. */
export function liveChecks(read: () => unknown, root: string, warn: (msg: string) => void): () => CheckDefs {
  let last = "";
  return () => {
    try { const defs = checksFor(read(), root); last = ""; return defs; }
    catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg !== last) warn(msg);
      last = msg;
      return {};
    }
  };
}

/** The next level whose model or effort really differs for this worker. A task without a level has no ladder to climb. */
export function nextLevel(worker: Pick<Worker, "model" | "levels">, level: TaskLevel | undefined): TaskLevel | undefined {
  if (!level) return undefined;
  const sig = (l: TaskLevel) => { const s: LevelSetting | undefined = worker.levels?.[l]; return `${s?.model ?? worker.model ?? ""}\0${s?.effort ?? ""}`; };
  return TASK_LEVELS.slice(TASK_LEVELS.indexOf(level) + 1).find((l) => worker.levels?.[l] && sig(l) !== sig(level));
}

const winQuote = (s: string) => (/^[\w./:\\=@-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`);

export function runCheck(name: string, def: CheckDef, cwd: string, signal: AbortSignal): Promise<CheckResult> {
  const started = Date.now();
  return new Promise((done) => {
    let output = "";
    let ended: CheckResult["status"] | undefined;
    const finish = (status: CheckResult["status"], exitCode?: number) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      // eslint-disable-next-line no-control-regex
      const clean = redactSecrets(output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")).trim();
      done({ name, status, exitCode, ms: Date.now() - started, output: clean.length > OUTPUT_CHARS ? `…${clean.slice(-OUTPUT_CHARS)}` : clean });
    };
    // The room's own variables (bot token, webhook secrets) are no business of a test run.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTROOM_")));
    const win = process.platform === "win32";
    // npm & co. are .cmd files on Windows and only start through a shell; the command is the owner's own text either way.
    const [exe, ...args] = win ? def.command.map(winQuote) : def.command;
    // Own process group, so a timeout also ends what the check started.
    let child: ReturnType<typeof spawn> | undefined;
    const kill = () => {
      if (!child?.pid) return;
      if (win) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child?.kill());
      else try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    };
    const onAbort = () => { ended ??= "aborted"; kill(); };
    const timer = setTimeout(() => { ended ??= "timeout"; kill(); }, def.timeoutSec * 1000);
    if (signal.aborted) return finish("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      child = spawn(exe, args, { cwd, env, shell: win, detached: !win, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) { output = e instanceof Error ? e.message : String(e); return finish("unavailable"); }
    // Keep more than is shown, so a secret cut in half at the edge is still recognised.
    const add = (d: Buffer) => { output = (output + d.toString("utf8")).slice(-OUTPUT_CHARS * 4); };
    child.stdout?.on("data", add);
    child.stderr?.on("data", add);
    child.on("error", (e) => { output += e.message; finish("unavailable"); });
    // `exit` + a short grace, not only `close`: a daemon the check left behind can hold the pipes open for ever.
    let over = false;
    const settle = (code: number | null) => { if (over) return; over = true; kill(); finish(ended ?? (code === 0 ? "passed" : "failed"), code ?? undefined); };
    child.on("close", settle);
    child.on("exit", (code) => { setTimeout(() => settle(code), 500).unref?.(); });
  });
}
