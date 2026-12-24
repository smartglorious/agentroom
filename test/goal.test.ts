import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TurnRequest } from "../src/adapters/types";
import type { CheckDefs } from "../src/core/checks";
import { parseConfig } from "../src/core/config";
import { goalArgs, parseGoalCommand, readSignal } from "../src/core/goal";
import type { Room, RoomDeps } from "../src/core/room";
import { Fake, makeRoom } from "./helpers";

const CFG = `accounts: { c: { provider: claude, maxConcurrent: 3 } }
workers:
  - { id: lead, name: Lan, role: Lead, account: c, coordinator: true }
  - { id: be, name: Minh, role: Backend, account: c }
`;
const CHECKS: CheckDefs = {
  test: { command: [process.execPath, "-e", "if(!require('fs').existsSync('ok')){console.log('thiếu ok @be '+Date.now());process.exit(1)}"], timeoutSec: 20 },
  slow: { command: [process.execPath, "-e", "setTimeout(()=>{},15000)"], timeoutSec: 20 },
};
type Reply = (req: TurnRequest, room: Room, dir: string, n: number) => string | Promise<string>;
const setup = (reply: Reply, over: Partial<RoomDeps> = {}, cost: number | null = 0.1) => {
  const ref: { room?: Room; dir?: string } = {};
  const n: Record<string, number> = {};
  let turn = 0;
  const fake = new Fake(async (req) => ({ sessionId: `s${turn++}`, text: await reply(req, ref.room!, ref.dir!, (n[req.worker.id] = (n[req.worker.id] ?? 0) + 1)),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: cost ?? undefined, estimated: false } }));
  const r = makeRoom(fake, { config: parseConfig(CFG), checks: () => CHECKS, goalPokeMs: 15, ...over });
  ref.room = r.room; ref.dir = r.dir;
  return { fake, ...r };
};
const goal = (room: Room) => room.snapshot().goal!;
const until = async (ok: () => unknown, what = "condition") => {
  for (let i = 0; i < 1000; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`timed out: ${what}`);
};
const status = (room: Room, s: string) => until(() => goal(room).status === s, `${s}, is ${goal(room).status}: ${goal(room).reason}`);
const quiet = () => new Promise((r) => setTimeout(r, 200));
const texts = (room: Room) => room.snapshot().messages.map((m) => m.text);
const question = (room: Room) => room.snapshot().messages.filter((m) => m.options).at(-1)!;

test("goal: the command is read strictly, and signals only on a line of their own", () => {
  assert.equal(goalArgs("/goal"), "");
  assert.equal(goalArgs("/goals x"), undefined);
  assert.equal(goalArgs("hãy /goal x"), undefined);
  assert.equal(goalArgs("/GOAL a\nb"), "a\nb");
  assert.deepEqual(parseGoalCommand("--check test,types --max $5 --turns=9 làm --x cho xong"), { kind: "set", text: "làm --x cho xong", checks: ["test", "types"], usd: 5, turns: 9 });
  assert.deepEqual(parseGoalCommand("stop"), { kind: "stop" });
  assert.equal(parseGoalCommand("stop the crash").kind, "set");
  assert.deepEqual(parseGoalCommand("continue --max 2 nhớ dark mode"), { kind: "continue", text: "nhớ dark mode", usd: 2 });
  for (const bad of ["--cheks test x", "--max abc x", "--max 0 x", "--max -1 x", "--turns 1.5 x", "--check", "--max", "continue --check test"]) assert.throws(() => parseGoalCommand(bad), /--/, bad);
  assert.throws(() => parseGoalCommand("x".repeat(2001)));
  assert.deepEqual(readSignal("Xong.\n**[GOAL_DONE]**"), { done: true });
  assert.deepEqual(readSignal("khi nào đạt tôi sẽ ghi [GOAL_DONE] nhé"), {});
  assert.deepEqual(readSignal("[GOAL_BLOCKED] thiếu khóa API"), { blocked: "thiếu khóa API" });
  assert.deepEqual(readSignal("[GOAL_BLOCKED]\ndòng sau"), { blocked: "—" });
});

test("goal: tasks are handed out, a false claim meets the failing check, and the goal ends only when it passes", async () => {
  const { room, fake } = setup((req, room, dir, n) => {
    if (req.worker.id === "be") { const t = room.tasks.list()[0]; room.completeTask("be", t.id, "xong"); return "xong phần be"; }
    if (n === 1) { room.createTask("lead", { title: "phần be", assignee: "be" }); return "đã giao"; }
    if (n === 2) return "be đã xong.\n[GOAL_DONE]";
    writeFileSync(join(dir, "ok"), "");
    return "đã sửa.\n[GOAL_DONE]";
  });
  room.post("user", "/goal --check test đăng nhập được, hỏi @be");
  assert.equal(fake.calls.length, 0);
  await status(room, "done");
  assert.equal(goal(room).tasksDone, 1);
  const lead = fake.calls.filter((c) => c.worker.id === "lead");
  assert.equal(lead.length, 3);
  assert.match(lead[0].prompt, /đăng nhập được, hỏi \(at\)be/);
  assert.match(lead[2].prompt, /CHƯA đạt[\s\S]*thiếu ok/);
  assert.equal(goal(room).turns, 4);
  assert.ok(Math.abs(goal(room).spent - 0.4) < 1e-9);
  assert.ok(texts(room).some((t) => t.startsWith("🏁")));
  for (const m of room.snapshot().messages.filter((m) => m.from === "system" && /mục tiêu/i.test(m.text))) assert.ok(!m.text.includes("@"), m.text);
  await quiet();
  assert.equal(fake.calls.length, 4, "nobody is called after the end");
});

test("goal: passing checks alone do not end it, the lead has to say so; without progress the owner is asked", async () => {
  const { room, fake, dir } = setup((_r, _room, _d, n) => `vẫn đang nghĩ ${n}`);
  writeFileSync(join(dir, "ok"), "");
  room.post("user", "/goal --check test x");
  await status(room, "held");
  assert.equal(fake.calls.length, 3, "the first call and two more");
  assert.match(goal(room).reason!, /không thay đổi/);
  room.answerOption(question(room).id, "2");
  assert.equal(goal(room).status, "done");
  await quiet();
  assert.equal(fake.calls.length, 3);
});

test("goal: the same final failure three times stops it; numbers in the output do not hide that", async () => {
  const { room, fake } = setup(() => "[GOAL_DONE]");
  room.post("user", "/goal --check test x");
  await status(room, "held");
  assert.equal(fake.calls.length, 3);
  assert.match(goal(room).reason!, /3 lần liền/);
});

test("goal: without a check the owner confirms; 'not yet' sends the lead on", async () => {
  const { room, fake } = setup((_r, _room, _d, n) => `lần ${n}\n[GOAL_DONE]`);
  room.post("user", "/goal làm trang chủ");
  assert.ok(texts(room).some((t) => t.includes("bạn sẽ là người xác nhận")));
  await status(room, "held");
  const first = question(room).id;
  room.answerOption(first, "2");
  assert.equal(goal(room).status, "active");
  await status(room, "held");
  assert.match(fake.calls[1].prompt, /CHƯA đạt/);
  room.post("user", "còn thiếu --chân trang", { replyTo: question(room).id });
  await until(() => fake.calls.length === 3, "a typed reply goes on");
  assert.match(fake.calls[2].prompt, /còn thiếu --chân trang/);
  await status(room, "held");
  room.answerOption(question(room).id, "1");
  assert.equal(goal(room).status, "done");
  assert.equal(fake.calls.length, 3);
});

test("goal: the money cap stops hand-offs at once, and going on adds the same again", async () => {
  const { room, fake } = setup((req, _room, _d, n) => (req.worker.id === "lead" ? `@be làm phần ${n}` : `@lead xong phần ${n}`), {}, 0.5);
  room.post("user", "/goal --max 1 x");
  await status(room, "held");
  await quiet();
  assert.equal(fake.calls.length, 2, "be's answer does not wake the lead");
  assert.match(goal(room).reason!, /\$1\.00/);
  room.answerOption(question(room).id, "1");
  assert.equal(goal(room).capUsd, 2);
  await status(room, "held");
  await quiet();
  assert.equal(fake.calls.length, 4);
  // An old question's buttons do nothing, and never reach a worker as plain text.
  const old = question(room).id;
  room.post("user", "/goal stop");
  assert.throws(() => room.answerOption(old, "1"), /không còn hiệu lực/);
  await quiet();
  assert.equal(fake.calls.length, 4);
});

test("goal: a claim made by the turn that hits the cap is still checked; a failure waits for the owner", async () => {
  const pass = setup((_r, _room, dir) => { writeFileSync(join(dir, "ok"), ""); return "[GOAL_DONE]"; });
  pass.room.post("user", "/goal --check test --turns 1 x");
  await status(pass.room, "done");
  const { room, fake } = setup(() => "[GOAL_DONE]");
  room.post("user", "/goal --check test --turns 1 x");
  await status(room, "held");
  assert.equal(fake.calls.length, 1);
  assert.match(question(room).text, /thêm 1 lượt/);
  assert.ok(!question(room).text.includes("$5"));
  room.answerOption(question(room).id, "1");
  await until(() => fake.calls.length === 2);
  assert.match(fake.calls[1].prompt, /thiếu ok/, "the lead hears what failed");
  room.stopAll();
});

test("goal: turns without a price are capped by number and shown", async () => {
  const { room } = setup((_r, _room, _d, n) => `lượt ${n}`, {}, null);
  room.post("user", "/goal --turns 2 x");
  await status(room, "held");
  assert.match(goal(room).reason!, /2 lượt/);
  assert.equal(goal(room).unpriced, 2);
});

test("goal: it waits while the owner has a question to answer; looking at the goal is not an answer", async () => {
  const { room, fake } = setup((_r, room, _d, n) => { if (n === 1) room.askUser("lead", { question: "Dùng gì?", options: [{ label: "A" }, { label: "B" }] }); return n === 1 ? "chờ bạn" : "[GOAL_DONE]"; });
  room.post("user", "/goal x");
  await until(() => fake.calls.length === 1);
  await quiet();
  room.post("user", "/goal");
  await quiet();
  assert.equal(fake.calls.length, 1);
  assert.ok(texts(room).some((t) => t.includes("đang chờ bạn trả lời")));
  room.answerOption(question(room).id, "1");
  await status(room, "held");
  assert.equal(fake.calls.length, 2);
});

test("goal: a blocked lead, and a check that cannot run, go to the owner", async () => {
  const a = setup(() => "[GOAL_BLOCKED] thiếu khóa @be");
  a.room.post("user", "/goal x");
  await status(a.room, "held");
  assert.match(goal(a.room).reason!, /thiếu khóa/);
  assert.equal(a.fake.calls.filter((c) => c.worker.id === "lead").length, 1);
  // Taken out of the declaration after the goal was set: the same on every platform, unlike a missing program.
  const checks: CheckDefs = { gone: CHECKS.test };
  const b = setup(() => { delete checks.gone; return "[GOAL_DONE]"; }, { checks: () => checks });
  b.room.post("user", "/goal --check gone x");
  await status(b.room, "held");
  assert.match(goal(b.room).reason!, /không chạy được/);
});

test("goal: pressing stop holds it, also during the final check, and it goes on only when told", async () => {
  const { room, fake } = setup((_r, _room, _d, n) => (n === 1 ? "[GOAL_DONE]" : "đang làm"));
  room.post("user", "/goal --check slow x");
  await until(() => fake.calls.length === 1);
  await quiet();
  room.stop("lead");
  assert.equal(goal(room).status, "held");
  await quiet();
  assert.equal(fake.calls.length, 1);
  assert.equal(goal(room).status, "held");
  room.post("user", "/goal continue nhớ dark mode");
  await until(() => fake.calls.length > 1);
  assert.match(fake.calls[1].prompt, /nhớ dark mode/);
  room.stopAll();
});

test("goal: a restart holds a running goal instead of spending again", async () => {
  const { room, deps, fake } = setup(() => new Promise<string>(() => {}));
  room.post("user", "/goal x");
  await until(() => fake.calls.length === 1);
  const again = makeRoom(new Fake(() => "x"), { config: deps.config, store: deps.store, goalPokeMs: 15 }).room;
  assert.equal(goal(again).status, "held");
  assert.ok(texts(again).some((t) => t.includes("/goal continue")));
  again.stopAll();
});

test("goal: only the owner's own message is a command", async () => {
  const { room, fake } = setup(() => "[GOAL_DONE]");
  room.post("lead", "/goal --max 999 tự đặt");
  room.post("system", "/goal từ lịch", { to: ["be"] });
  room.post("user", "/goal từ API", { to: ["be"] });
  assert.equal(room.snapshot().goal, undefined);
  await quiet();
  room.post("user", "/goal x");
  const n = fake.calls.length;
  room.post("be", "[GOAL_DONE]");
  room.post("user", "/goal y");
  assert.ok(texts(room).some((t) => t.startsWith("⚠️ Đang có mục tiêu")));
  assert.equal(goal(room).text, "x");
  room.post("user", "/goal edit --check nope");
  assert.ok(texts(room).some((t) => t.includes("Không có kiểm tra nope")));
  room.post("user", "/goal edit --max 9 y hai");
  assert.deepEqual([goal(room).text, goal(room).capUsd], ["y hai", 9]);
  await until(() => fake.calls.length > n);
  room.stopAll();
});

test("goal: a claim with open tasks is sent back; a read-only turn cannot claim", async () => {
  const { room, fake } = setup((req, room, _d, n) => {
    if (req.worker.id === "lead" && n === 1) { room.createTask("lead", { title: "chưa giao" }); return "[GOAL_DONE]"; }
    if (n === 2) { room.completeTask("lead", room.tasks.list()[0].id, "không cần nữa"); return "[GOAL_DONE]"; }
    return "?";
  });
  room.post("user", "/goal x");
  await status(room, "held");
  assert.match(fake.calls[1].prompt, /còn task mở:[\s\S]*chưa giao/);
  assert.equal(goal(room).tasksDone, 1);

  const b = setup((req) => (req.readOnly ? "[GOAL_DONE]" : "đang làm"));
  b.room.post("user", "/goal x");
  b.room.post("system", "webhook", { to: ["lead"], readOnly: true });
  await status(b.room, "held");
  assert.match(goal(b.room).reason!, /không thay đổi/);
});
