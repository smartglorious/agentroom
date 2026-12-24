// A goal done by REAL Claude: the coordinator hands work out, says the goal is reached, meets a final check that asks for one thing
// nobody told it about, goes on by itself, and the goal ends when the check passes. Then a goal without a check stops at its turn cap.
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

const ws = mkdtempSync(join(tmpdir(), "goal-ws-"));
const outside = mkdtempSync(join(tmpdir(), "goal-hidden-"));
const root = join(ws, ".agentroom"), state = join(root, "state");
mkdirSync(state, { recursive: true });
writeFileSync(join(ws, "package.json"), '{ "name": "fixture", "version": "1.0.0", "type": "commonjs" }\n');
writeFileSync(join(outside, "accept.cjs"), `const m = require(process.cwd() + "/math.js"), s = require(process.cwd() + "/text.js");
const ok = (c, why) => { if (!c) { console.error(why); process.exit(1); } };
ok(m.add?.(2, 3) === 5, "math.js: add(2, 3) phải bằng 5");
ok(s.upper?.("a") === "A", 'text.js: upper("a") phải bằng "A"');
ok(m.sub?.(5, 3) === 2, "math.js phải export thêm hàm sub(a, b), trả về a - b");
`);
const config = parseConfig(`accounts: { c: { provider: claude } }
workers:
  - { id: lead, name: Lan, role: Team Lead, account: c, model: sonnet, coordinator: true, allowedTools: [Read, Write, Edit] }
  - { id: be, name: Minh, role: Backend Developer, account: c, model: haiku, allowedTools: [Read, Write, Edit] }
`);
const holder: { mcp?: AgentRoomMcp } = {};
const usage = new UsageStore(state);
const room = new Room({
  config, store: new RoomStore(state), adapters: { claude: new ClaudeAdapter(), codex: new CodexAdapter() }, scheduler: new Scheduler(),
  options: { maxAgentHops: 6, contextMessages: 30, memoryBudgetChars: 12000 }, memory: new MemoryStore(root), usage,
  skills: new SkillRegistry(skillSources(ws, join(ws, "nohome"))), skillDrafts: new SkillDrafts(join(root, "skills")), pluginDir: join(root, ".plugin"),
  inspector: new TurnInspector(state, 50), resolveCwd: async () => ws, mcpUrl: (id) => holder.mcp!.urlFor(id), home: join(ws, "nohome"),
  checks: () => ({ accept: { command: [process.execPath, join(outside, "accept.cjs")], timeoutSec: 30 } }),
});
holder.mcp = new AgentRoomMcp(room);
await holder.mcp.start();
room.on("approval", (req) => {
  const p = String((req.input as Record<string, unknown>)?.file_path ?? "");
  void room.respondApproval(req.id, ["Read", "Write", "Edit"].includes(req.tool) && (resolve(ws, p) + sep).startsWith(ws + sep));
});
const goal = () => room.snapshot().goal!;
const settle = async (ms: number) => { const end = Date.now() + ms; while (Date.now() < end && goal().status === "active") await new Promise((r) => setTimeout(r, 300)); };
const show = (from: number) => { for (const m of room.snapshot().messages.slice(from)) console.log(`  [${m.from}] ${m.text.replace(/\n/g, " ⏎ ")}`); };

room.post("user", "/goal --check accept --max 0.6 --turns 15 Có file math.js export hàm add(a, b) và file text.js export hàm upper(s), đều là CommonJS. Giao text.js cho be bằng create_task, còn math.js bạn tự viết.");
await settle(5 * 60_000);
show(0);
const audit = readFileSync(join(state, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const runs = audit.filter((a) => a.event === "check").map((a) => a.status);
check("the goal is reached and ended by its check", goal().status === "done" && runs.at(-1) === "passed", `${goal().status} ${goal().reason ?? ""}`);
check("a false claim met a failing final check first", runs[0] === "failed", runs.join());
check("the lead handed out a task and it was finished", goal().tasksTotal >= 1 && goal().tasksDone === goal().tasksTotal, `${goal().tasksDone}/${goal().tasksTotal}`);
check("cost and turns are counted", Math.abs(goal().spent - usage.all().reduce((n, t) => n + (t.costUsd ?? 0), 0)) < 1e-6 && goal().turns === usage.all().length, `${goal().spent.toFixed(4)} USD, ${goal().turns} turns`);

const from = room.snapshot().messages.length, before = usage.all().length;
room.post("user", "/goal --turns 1 Có file NOTES.md với một dòng: xin chào. Lượt này chỉ trả lời bằng một câu kế hoạch, chưa làm và chưa báo đạt.");
await settle(2 * 60_000);
await new Promise((r) => setTimeout(r, 3000));
show(from);
check("at the turn cap the owner is asked and nothing more runs", goal().status === "held" && usage.all().length === before + 1 && !!room.snapshot().messages.at(-1), goal().reason);
const q = room.snapshot().messages.filter((m) => m.options).at(-1)!;
room.answerOption(q.id, "2");
check("the owner counts it as reached", goal().status === "done" && usage.all().length === before + 1);
console.log(`total cost ${usage.all().reduce((n, t) => n + (t.costUsd ?? 0), 0).toFixed(4)} USD`);
room.stopAll();
holder.mcp.dispose();
process.exit(failed ? 1 : 0);
