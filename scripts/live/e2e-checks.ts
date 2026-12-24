// A task with an acceptance check, done by REAL Claude: a small model fails twice, the task climbs a level, a larger model finishes it.
// Then one that cannot pass: its check outlives the turn, there is no level left, and the owner decides.
// The check lives outside the project and asks for one more thing each time, so the two failures are real and not left to chance.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { ClaudeAdapter } from "../../src/adapters/claude";
import { CodexAdapter } from "../../src/adapters/codex";
import { parseConfig } from "../../src/core/config";
import { TurnInspector } from "../../src/core/inspector";
import { MemoryStore } from "../../src/core/memory";
import { Room } from "../../src/core/room";
import { Scheduler } from "../../src/core/scheduler";
import { SkillDrafts, SkillRegistry, skillSources } from "../../src/core/skills";
import { RoomStore } from "../../src/core/store";
import { UsageStore } from "../../src/core/usage";
import { AgentRoomMcp } from "../../src/mcp/server";

let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!ok) failed++; };

const ws = mkdtempSync(join(tmpdir(), "checks-ws-"));
const outside = mkdtempSync(join(tmpdir(), "checks-hidden-"));
const root = join(ws, ".agentroom"), state = join(root, "state");
mkdirSync(state, { recursive: true });
writeFileSync(join(ws, "package.json"), '{ "name": "fixture", "version": "1.0.0", "type": "commonjs" }\n');
writeFileSync(join(outside, "accept.cjs"), `const m = require(process.cwd() + "/math.js");
for (const [name, args, want] of [["add", [2, 3], 5], ["double", [4], 8], ["triple", [4], 12]]) {
  if (typeof m[name] !== "function") { console.error("math.js phải export thêm hàm " + name + (name === "add" ? "(a, b)" : "(x)")); process.exit(1); }
  if (m[name](...args) !== want) { console.error(name + "(" + args + ") phải bằng " + want); process.exit(1); }
}
`);

const config = parseConfig(`accounts: { c: { provider: claude } }
limits: { usdPerTask: 0.5 }
workers:
  - { id: be, name: Minh, role: Backend Developer, account: c, model: sonnet, allowedTools: [Read, Write, Edit], levels: { low: { model: haiku, effort: low }, mid: { model: sonnet, effort: low } } }
`);
const holder: { mcp?: AgentRoomMcp } = {};
const usage = new UsageStore(state);
const room = new Room({
  config, store: new RoomStore(state), adapters: { claude: new ClaudeAdapter(), codex: new CodexAdapter() }, scheduler: new Scheduler(),
  options: { maxAgentHops: 6, contextMessages: 30, memoryBudgetChars: 12000 }, memory: new MemoryStore(root), usage,
  skills: new SkillRegistry(skillSources(ws, join(ws, "nohome"))), skillDrafts: new SkillDrafts(join(root, "skills")), pluginDir: join(root, ".plugin"),
  inspector: new TurnInspector(state, 50),
  checkWaitMs: 1500, resolveCwd: async () => ws, mcpUrl: (id) => holder.mcp!.urlFor(id), home: join(ws, "nohome"),
  checks: () => ({ accept: { command: [process.execPath, join(outside, "accept.cjs")], timeoutSec: 30 },
    // Never passes, and takes longer than complete_task waits: the result comes by message, after the turn.
    never: { command: [process.execPath, "-e", "setTimeout(() => { console.error('chữ ký phát hành không hợp lệ (chỉ người dùng ký được)'); process.exit(1); }, 4000)"], timeoutSec: 30 } }),
});
holder.mcp = new AgentRoomMcp(room);
await holder.mcp.start();
room.on("approval", (req) => {
  const p = String((req.input as Record<string, unknown>)?.file_path ?? "");
  void room.respondApproval(req.id, ["Read", "Write", "Edit"].includes(req.tool) && (resolve(ws, p) + sep).startsWith(ws + sep));
});

const task = room.createTask("user", { title: "Viết math.js", assignee: "be", level: "low", checks: ["accept"],
  description: "Tạo file math.js (CommonJS) export hàm add(a, b). Chỉ làm đúng phần được yêu cầu; xong thì gọi complete_task, trượt thì sửa theo thông báo rồi gọi lại." });
const until = Date.now() + 4 * 60_000;
const over = () => room.tasks.get(task.id)!.status === "done" || room.snapshot().messages.some((m) => m.options);
while (Date.now() < until && !over()) await new Promise((r) => setTimeout(r, 300));
// Let the last turn write its usage line.
for (let i = 0; i < 100 && room.snapshot().statuses.some((s) => s.state !== "idle" && s.state !== "error"); i++) await new Promise((r) => setTimeout(r, 300));

for (const m of room.snapshot().messages) console.log(`  [${m.from}] ${m.text.replace(/\n/g, " ⏎ ")}`);
const audit = readFileSync(join(state, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const runs = audit.filter((a) => a.event === "check").map((a) => a.status);
const turns = usage.all().filter((t) => t.taskId === task.id);
for (const t of turns) console.log(`  [turn] ${JSON.stringify(t)}`);
const end = room.tasks.get(task.id)!;
check("two failures, then a pass", runs.join() === "failed,failed,passed", runs.join());
check("the task climbed one level", end.level === "mid" && audit.filter((a) => a.event === "escalate").length === 1, `level=${end.level}`);
check("the turns ran on the small, then the larger model", turns.length === 2 && /haiku/.test(turns[0].model ?? "") && /sonnet/.test(turns[1].model ?? ""), turns.map((t) => t.model).join(" → "));
check("done, with the passed check in its result", end.status === "done" && /accept/.test(end.result ?? ""), end.status);

// Second task: background check, no level to climb, so the owner is asked and accepts.
const t2 = room.createTask("user", { title: "Viết NOTES.md", assignee: "be", level: "mid", checks: ["never"],
  description: "Tạo file NOTES.md có đúng một dòng: xin chào. Xong thì gọi complete_task. Nếu kiểm tra trượt mà bạn không sửa được bằng cách sửa file, vẫn gọi complete_task lại một lần rồi kết thúc lượt." });
const until2 = Date.now() + 2 * 60_000;
const ask = () => room.snapshot().messages.find((m) => m.options && m.taskId === t2.id);
while (Date.now() < until2 && !ask()) await new Promise((r) => setTimeout(r, 300));
for (let i = 0; i < 100 && room.snapshot().statuses.some((s) => s.state !== "idle" && s.state !== "error"); i++) await new Promise((r) => setTimeout(r, 300));
for (const m of room.snapshot().messages.filter((m) => m.taskId === t2.id)) console.log(`  [${m.from}] ${m.text.replace(/\n/g, " ⏎ ")}`);
check("a slow check reports after the turn and wakes the worker", room.snapshot().messages.some((m) => m.taskId === t2.id && m.text.startsWith("❌")));
check("out of levels the owner is asked", !!ask() && room.tasks.get(t2.id)!.status !== "done");
const before = usage.all().length;
if (ask()) room.answerOption(ask()!.id, "2");
check("accepting it finishes the task and spends no turn", room.tasks.get(t2.id)!.status === "done" && usage.all().length === before);
console.log(`total cost ${usage.all().reduce((n, t) => n + (t.costUsd ?? 0), 0).toFixed(4)} USD`);
room.stopAll();
holder.mcp.dispose();
process.exit(failed ? 1 : 0);
