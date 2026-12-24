// `npm run bench:ladder`: does "start cheap, climb when the check fails" pay off? The real Room, real check processes, a SCRIPTED model.
// The difficulty of each task and the size of an attempt are assumptions printed with the result, so this shows how the mechanism
// behaves and where it stops paying. It is not a measurement of any model.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../../src/core/config";
import type { Room } from "../../src/core/room";
import type { TaskLevel } from "../../src/core/types";
import { Fake, idle, makeRoom } from "../helpers";

const LEVELS: TaskLevel[] = ["low", "mid", "high"];
/** USD per million tokens (input, output) of a small, a middle and a large model. */
const PRICE = { low: [0.1, 0.5], mid: [2, 10], high: [4, 20] } as const;
const IN = 40_000, OUT = 4_000;
const cost = (l: TaskLevel) => (PRICE[l][0] * IN + PRICE[l][1] * OUT) / 1e6;
const MIXES: Record<string, number[]> = { "mostly easy": [6, 3, 1], "mostly hard": [1, 3, 6] };
const POLICIES = [
  { name: "low, no check", start: "low", check: false },
  { name: "always high + check", start: "high", check: true },
  { name: "ladder from low + check", start: "low", check: true },
  { name: "ladder from mid + check", start: "mid", check: true },
] as const;

const config = () => parseConfig(`accounts: { c: { provider: claude } }
workers: [{ id: w, name: W, role: Dev, account: c, model: mid, levels: { low: { model: low }, mid: { model: mid }, high: { model: high } } }]
`);
const check = { ok: { command: [process.execPath, "-e", "process.exit(require('fs').existsSync('ok')?0:1)"], timeoutSec: 20 } };

/** One task of the given difficulty: an attempt succeeds exactly when the model's level reaches it. */
export async function runTask(need: number, start: TaskLevel, checked: boolean) {
  const ref: { room?: Room; dir?: string } = {};
  let usd = 0, attempts = 0, good = false;
  const fake = new Fake(async (req) => {
    const level = req.worker.model as TaskLevel;
    for (let i = 0; i < 2; i++) {
      usd += cost(level);
      attempts++;
      if (LEVELS.indexOf(level) >= need) { good = true; writeFileSync(join(ref.dir!, "ok"), ""); }
      if ((await ref.room!.finishTask("w", ref.room!.tasks.list()[0].id, "xong")).done) break;
    }
    return "xong";
  });
  const made = makeRoom(fake, { config: config(), checks: () => check });
  Object.assign(ref, made);
  const t = made.room.createTask("user", { title: "x", assignee: "w", level: start, checks: checked ? ["ok"] : [] });
  await idle(made.room);
  const done = made.room.tasks.get(t.id)!.status === "done";
  made.room.stopAll();
  return { usd, attempts, good, done, turns: fake.calls.length };
}

const main = async () => {
  console.log(`ladder (SIMULATION, scripted model): ${IN / 1000}K input + ${OUT / 1000}K output per attempt, no cache; an attempt passes when the level reaches the task's difficulty\n`);
  let bad = false;
  for (const [mix, counts] of Object.entries(MIXES)) {
    console.log(`${mix} (easy/medium/hard = ${counts.join("/")})`);
    console.log("  policy                    really done   wrongly done   attempts   turns   assumed USD");
    for (const p of POLICIES) {
      const needs = counts.flatMap((n, need) => Array<number>(n).fill(need));
      const runs = await Promise.all(needs.map((need) => runTask(need, p.start, p.check)));
      const sum = (f: (r: (typeof runs)[number]) => number) => runs.reduce((n, r) => n + f(r), 0);
      const wrong = sum((r) => Number(r.done && !r.good));
      if (p.check && (wrong || sum((r) => Number(r.done)) !== runs.length)) bad = true;
      console.log(`  ${p.name.padEnd(25)} ${`${sum((r) => Number(r.done && r.good))}/${runs.length}`.padEnd(13)} ${String(wrong).padEnd(14)} ${String(sum((r) => r.attempts)).padEnd(10)} ${String(sum((r) => r.turns)).padEnd(7)} ${sum((r) => r.usd).toFixed(2)}`);
    }
    console.log("");
  }
  console.log(bad ? "FAILED: a checked task was done without passing, or never finished." : "OK: every checked task was done only after passing.");
  process.exit(bad ? 1 : 0);
};
void main();
