import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CodexAdapter } from "../src/adapters/codex";
import type { TurnRequest } from "../src/adapters/types";
import type { CheckDefs } from "../src/core/checks";
import { parseConfig } from "../src/core/config";
import type { Room } from "../src/core/room";
import { AgentRoomMcp } from "../src/mcp/server";
import { Fake, idle, makeRoom } from "./helpers";

const CFG = `accounts: { c: { provider: claude, maxConcurrent: 3 }, x: { provider: codex }, r: { provider: claude, host: box } }
hosts: { box: { ssh: u@box, repo: /srv/app } }
workers:
  - { id: lead, name: Lan, role: Lead, account: c, coordinator: true }
  - { id: be, name: Minh, role: Backend, account: c, model: s, levels: { low: { model: h, effort: low }, mid: { model: s }, high: { model: o, effort: high } } }
  - { id: cx, name: Cx, role: Dev, account: x, levels: { high: { model: g, effort: high } } }
  - { id: far, name: Far, role: Dev, account: r }
`;
const file = (code: string, timeoutSec = 20) => ({ command: [process.execPath, "-e", code], timeoutSec });
/** Passes once the worker's folder has a file named `ok`. */
const CHECKS: CheckDefs = { test: file("if(!require('fs').existsSync('ok')){console.log('thiếu ok @be @all');process.exit(1)}") };

const setup = (reply: (req: TurnRequest, room: Room, dir: string) => Promise<string>, checks: CheckDefs = CHECKS, over = {}) => {
  const ref: { room?: Room; dir?: string } = {};
  const fake = new Fake((req) => reply(req, ref.room!, ref.dir!));
  const r = makeRoom(fake, { config: parseConfig(CFG), checks: () => checks, ...over });
  ref.room = r.room; ref.dir = r.dir;
  return { fake, ...r };
};
const texts = (room: Room) => room.snapshot().messages.map((m) => m.text);
const NOOP = async () => "[NOOP]";

test("verified: a task with a check is done only once the check passes, in the same turn", async () => {
  const seen: string[] = [];
  const { room, fake } = setup(async (req, room, dir) => {
    if (req.worker.id !== "be") return "[NOOP]";
    const id = room.tasks.list()[0].id;
    const first = await room.finishTask("be", id, "xong");
    assert.equal(first.done, false);
    seen.push(room.tasks.get(id)!.status, (first as { text: string }).text);
    writeFileSync(join(dir, "ok"), "");
    assert.equal((await room.finishTask("be", id, "xong thật")).done, true);
    return "đã làm xong";
  });
  const t = room.createTask("lead", { title: "x", assignee: "be", level: "low", checks: ["test", "test"] });
  await idle(room);
  assert.notEqual(seen[0], "done");
  assert.match(seen[1], /thiếu ok/, "the worker sees why");
  assert.equal(room.tasks.get(t.id)!.status, "done");
  assert.match(room.tasks.get(t.id)!.result!, /xong thật\n.*test/);
  assert.equal(fake.calls.filter((c) => c.worker.id === "be").length, 1, "repaired without another turn");
  assert.ok(texts(room).some((x) => x.includes("Task chỉ xong khi")), "the assignee is told");
});

test("verified: two failures move the task up one level, on a new session with the stronger model", async () => {
  const { room, fake } = setup(async (req, room, dir) => {
    if (req.worker.id !== "be") return "[NOOP]";
    const id = room.tasks.list()[0].id;
    if (req.worker.model === "o") writeFileSync(join(dir, "ok"), "");
    for (let i = 0; i < 2; i++) if ((await room.finishTask("be", id, "xong")).done) break;
    return "hết lượt";
  });
  const t = room.createTask("lead", { title: "sửa @qa", assignee: "be", level: "low", checks: ["test"] });
  await idle(room);
  const be = fake.calls.filter((c) => c.worker.id === "be");
  assert.deepEqual(be.map((c) => [c.worker.model, c.effort, c.sessionId]), [["h", "low", undefined], ["s", undefined, undefined], ["o", "high", undefined]]);
  assert.match(be[1].prompt, /thiếu ok/, "the new session gets the failure");
  assert.equal(room.tasks.get(t.id)!.status, "done");
  assert.equal(room.tasks.get(t.id)!.level, "high");
  for (const m of room.snapshot().messages.filter((m) => m.text.startsWith("⬆️"))) { assert.deepEqual(m.to, ["be"]); assert.ok(!m.text.includes("@"), m.text); }
});

const stuck = async (over = {}) => {
  const s = setup(async (req, room) => {
    if (req.worker.id !== "be") return "[NOOP]";
    const id = room.tasks.list()[0].id;
    for (let i = 0; i < 2; i++) await room.finishTask("be", id, "xong").catch(() => undefined);
    return `lượt ${Math.random()}`;
  }, CHECKS, over);
  const t = s.room.createTask("lead", { title: "x", assignee: "be", level: "high", checks: ["test"] });
  const next = s.room.createTask("lead", { title: "sau", dependsOn: [t.id] });
  await idle(s.room);
  return { ...s, t, next, q: s.room.snapshot().messages.find((m) => m.options)! };
};

test("verified: out of levels the owner is asked and complete_task is refused until they answer", async () => {
  const { room, t, q, fake } = await stuck();
  assert.equal(room.tasks.get(t.id)!.status === "done", false);
  assert.equal(q.options!.items.length, 3);
  await assert.rejects(room.finishTask("be", t.id, "x"), /chờ người dùng/);
  assert.equal(room.snapshot().tasks[0].checkHold, true);
  const before = fake.calls.length;
  room.answerOption(q.id, "1");
  await idle(room);
  assert.equal(fake.calls.length, before + 1, "retry wakes the worker");
  assert.equal(room.snapshot().messages.filter((m) => m.options).length, 2, "and it asks again when it fails again");
});

test("verified: only the owner can accept a task that did not pass; that opens what depends on it", async () => {
  const { room, t, q, next, fake } = await stuck();
  const before = fake.calls.filter((c) => c.worker.id === "be").length;
  room.answerOption(q.id, "2");
  await idle(room);
  assert.equal(room.tasks.get(t.id)!.status, "done");
  assert.match(room.tasks.get(t.id)!.result!, /chấp nhận/);
  assert.equal(room.tasks.get(next.id)!.status, "todo");
  assert.equal(fake.calls.filter((c) => c.worker.id === "be").length, before, "no turn spent");
  assert.throws(() => room.answerOption(q.id, "1"), /đã được trả lời/);
});

test("verified: a worker cannot get past the check by asking its own question or calling completeTask", async () => {
  const { room, t } = await stuck();
  const own = room.askUser("be", { question: "ok?", options: [{ label: "a" }, { label: "b" }] }, t.id);
  room.answerOption(own.id, "2");
  await idle(room);
  assert.notEqual(room.tasks.get(t.id)!.status, "done");
  assert.throws(() => room.completeTask("be", t.id, "x"), /kiểm tra/);
  await assert.rejects(room.finishTask("lead", t.id, "x"), /thuộc về be/);
});

test("verified: leaving it keeps the hold; a message from the owner in the task releases it; both survive a restart", async () => {
  const { room, t, q, deps } = await stuck();
  room.answerOption(q.id, "3");
  await idle(room);
  await assert.rejects(room.finishTask("be", t.id, "x"), /chờ người dùng/);
  const again = makeRoom(new Fake(NOOP), { config: deps.config, checks: () => CHECKS, store: deps.store });
  await assert.rejects(again.room.finishTask("be", t.id, "x"), /chờ người dùng/);
  again.room.post("user", `@be làm tiếp ${t.id}`);
  await idle(again.room);
  assert.equal((await again.room.finishTask("be", t.id, "x")).done, false, "runs again");
});

test("verified: a slow check goes on after the turn and still decides", async () => {
  const slow = { test: file("setTimeout(()=>process.exit(require('fs').existsSync('ok')?0:1),400)") };
  const { room, dir } = setup(NOOP, slow, { checkWaitMs: 20 });
  const t = room.createTask("user", { title: "x", assignee: "be", checks: ["test"] });
  await idle(room);
  const r = await room.finishTask("be", t.id, "xong");
  assert.equal(r.done, false);
  await assert.rejects(room.finishTask("be", t.id, "xong"), /đang chạy/);
  await new Promise((f) => setTimeout(f, 1200));
  assert.ok(room.snapshot().messages.some((m) => m.text.startsWith("❌") && m.to[0] === "be"), "failure wakes the worker");
  writeFileSync(join(dir, "ok"), "");
  await room.finishTask("be", t.id, "xong");
  await new Promise((f) => setTimeout(f, 1200));
  assert.equal(room.tasks.get(t.id)!.status, "done");
  assert.ok(texts(room).some((x) => x.startsWith("✅ Task")));
});

test("verified: stop ends a running check without counting it; a restart says a background check was lost", async () => {
  const { room, deps } = setup(NOOP, { test: file("setInterval(()=>{},1e3)") }, { checkWaitMs: 20 });
  const t = room.createTask("user", { title: "x", assignee: "be", checks: ["test"] });
  await idle(room);
  await room.finishTask("be", t.id, "x");
  const again = makeRoom(new Fake(NOOP), { config: deps.config, checks: () => CHECKS, store: deps.store });
  assert.ok(texts(again.room).some((x) => x.includes("bị ngắt khi phòng khởi động lại")));
  room.stop("be");
  await new Promise((f) => setTimeout(f, 800));
  assert.equal(room.snapshot().tasks[0].checkFails, 0);
  assert.equal(room.tasks.get(t.id)!.status === "done", false);
});

test("verified: a check that cannot run neither passes nor counts against the worker", async () => {
  const checks: CheckDefs = { ...CHECKS };
  const { room } = setup(NOOP, checks);
  const t = room.createTask("user", { title: "x", assignee: "be", level: "low", checks: ["test"] });
  await idle(room);
  delete checks.test;
  for (let i = 0; i < 3; i++) assert.equal((await room.finishTask("be", t.id, "x")).done, false);
  assert.equal(room.snapshot().tasks[0].checkFails, 0);
  assert.equal(room.tasks.get(t.id)!.level, "low");
});

test("verified: a read-only turn never runs a check; a host that cannot be reached is not the worker's failure", async () => {
  let err = "";
  const { room, dir } = setup(async (req, room) => { if (req.worker.id === "be") await room.finishTask("be", room.tasks.list()[0].id, "x").catch((e) => { err = e.message; }); return "[NOOP]"; },
    { test: file("require('fs').writeFileSync('ran','')") });
  room.createTask("lead", { title: "x", checks: ["test"] });
  room.post("system", "payload", { to: ["be"], readOnly: true });
  await idle(room);
  assert.match(err, /chỉ-đọc/);
  assert.ok(!existsSync(join(dir, "ran")));
  const far = await room.finishTask("far", room.tasks.list()[0].id, "x");
  assert.equal(far.done, false);
  assert.match((far as { text: string }).text, /chưa cấu hình kết nối/);
  assert.equal(room.snapshot().tasks[0].checkFails, 0);
  assert.ok(!existsSync(join(dir, "ran")), "never runs here instead of on the host");
});

test("verified: a check is chosen by name only, and unchecked tasks work as before", async () => {
  const { room } = setup(NOOP);
  assert.throws(() => room.createTask("lead", { title: "x", checks: ["rm -rf /"] }), /Không có kiểm tra/);
  const t = room.createTask("user", { title: "x", assignee: "be" });
  assert.equal((await room.finishTask("be", t.id, "xong")).done, true);
  assert.equal(room.tasks.get(t.id)!.result, "xong");
});

test("verified: over MCP the checks parameter exists only when checks are declared", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  for (const checks of [CHECKS, {}] as CheckDefs[]) {
    const { room, dir } = setup(NOOP, checks);
    const mcp = new AgentRoomMcp(room);
    await mcp.start();
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp.urlFor("be"))));
    const create = (await client.listTools()).tools.find((t) => t.name === "create_task")!;
    assert.equal("checks" in create.inputSchema.properties!, "test" in checks);
    if ("test" in checks) {
      const say = async (name: string, args: object) => ((await client.callTool({ name, arguments: args as never })).content as { text: string }[])[0].text;
      const id = JSON.parse(await say("create_task", { title: "x", checks: ["test"] })).id;
      assert.match(await say("complete_task", { id, result: "r" }), /trượt/);
      writeFileSync(join(dir, "ok"), "");
      assert.equal(JSON.parse(await say("complete_task", { id, result: "r" })).task.status, "done");
    }
    await client.close();
    mcp.dispose();
  }
});

test("codex: the level's effort reaches the CLI", { skip: process.platform === "win32" }, async () => {
  const { room, fake, dir } = setup(NOOP);
  room.createTask("lead", { title: "x", assignee: "cx", level: "high" });
  await idle(room);
  const call = fake.calls.find((c) => c.worker.id === "cx")!;
  assert.equal(call.effort, "high");
  const exe = join(dir, "codex");
  writeFileSync(exe, `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>{require('fs').writeFileSync(${JSON.stringify(join(dir, "argv"))},process.argv.slice(2).join('\\n'));for(const e of [{type:'thread.started',thread_id:'t'},{type:'item.completed',item:{id:'1',type:'agent_message',text:'kết quả',phase:'final_answer'}},{type:'item.completed',item:{id:'2',type:'agent_message',text:'ghi chú',phase:'commentary'}},{type:'turn.completed',usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1}}])console.log(JSON.stringify(e))})`, { mode: 0o755 });
  const out = await new CodexAdapter(() => exe).runTurn({ ...call, cwd: dir });
  assert.equal(out.text, "kết quả");
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync(join(dir, "argv"), "utf8"), /model_reasoning_effort="high"/);
});
