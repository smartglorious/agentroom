/* eslint-disable @typescript-eslint/no-explicit-any */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chatPage } from "../src/ui/page";
import { type ViewContext, ViewModel } from "../src/ui/viewModel";
import { Fake, idle, makeRoom } from "./helpers";

function setup(over: Partial<ViewContext> = {}) {
  const r = makeRoom(new Fake((q) => `xong ${q.worker.id}`));
  const cron = Object.assign(new EventEmitter(), { statuses: () => [], runNow: (id: string) => { calls.push(["runNow", id]); return id !== "busy"; }, setEnabled: (...a: unknown[]) => calls.push(["setEnabled", ...a]) });
  const calls: unknown[][] = [];
  const ctx = { room: r.room, cron, usage: r.deps.usage, config: r.deps.config, ...over } as unknown as ViewContext;
  const open = (handlers: Record<string, unknown> = {}) => {
    const got: any[] = [], said: string[] = [], ran: string[] = [];
    const vm = new ViewModel({ post: (m) => got.push(m), warn: (t) => said.push("warn " + t), info: (t) => said.push("info " + t), run: (c) => ran.push(c) }, handlers as never);
    vm.attach(ctx);
    return { vm, got, said, ran, types: () => got.map((m) => m.type) };
  };
  return { ...r, calls, ctx, open };
}

test("view model: two pages on one room both follow it; closing one leaves the other", async () => {
  const s = setup(), a = s.open(), b = s.open();
  assert.deepEqual([a.types(), b.types()], [["init"], ["init"]]);
  a.vm.onMessage({ type: "send", text: "  @be chào  " });
  await idle(s.room);
  const texts = (p: typeof a) => p.got.filter((m) => m.type === "message").map((m) => m.msg.text);
  assert.ok(texts(a).includes("@be chào") && texts(a).includes("xong be"));
  assert.deepEqual(texts(b), texts(a));
  b.vm.onMessage({ type: "setRange", range: "7d" });
  assert.equal(b.got.at(-1).range, "7d");
  a.vm.dispose();
  const n = a.got.length;
  s.room.post("user", "tiếp");
  assert.equal(a.got.length, n); assert.equal(texts(b).at(-1), "tiếp");
  await idle(s.room);
  b.vm.dispose();
  for (const e of ["message", "status", "approval", "tasks", "goal", "usage", "drafts", "autonomy", "plan"]) assert.equal(s.room.listenerCount(e as never), 0, `${e}: nothing left listening`);
});

test("view model: every message of the page reaches the right function", () => {
  const s = setup(), done: unknown[][] = s.calls;
  const spy = (o: any, names: string[]) => { for (const n of names) o[n] = (...a: unknown[]) => { done.push([n, ...a]); }; };
  spy(s.room, ["post", "answerOption", "respondApproval", "stop", "approveSkill", "rejectSkill", "allowBudgetToday"]);
  s.ctx.hosts = Object.assign(new EventEmitter(), { statuses: () => [], check: (n?: string) => done.push(["check", n]) }) as never;
  const h: Record<string, unknown> = {}; spy(h, ["inspect", "openFile", "copy", "setAutonomy", "openConfig"]);
  h.settings = async (c?: unknown) => { done.push(["settings", c]); return { type: "settings" }; };
  const p = s.open(h);
  const account = s.deps.config.accounts[0].id;
  const cases: [any, unknown[]][] = [
    [{ type: "send", text: "chào", replyTo: "m1" }, ["post", "user", "chào", { replyTo: "m1" }]],
    [{ type: "answerOption", messageId: "m", optionId: "o" }, ["answerOption", "m", "o"]],
    [{ type: "approve", id: "a", allow: true }, ["respondApproval", "a", true]],
    [{ type: "approve", id: "a" }, ["respondApproval", "a", false]],
    [{ type: "stop", workerId: "be" }, ["stop", "be"]],
    [{ type: "approveSkill", name: "x" }, ["approveSkill", "x"]],
    [{ type: "rejectSkill", name: "x" }, ["rejectSkill", "x"]],
    [{ type: "allowBudget", account }, ["allowBudgetToday", account]],
    [{ type: "runSchedule", id: "n" }, ["runNow", "n"]],
    [{ type: "toggleSchedule", id: "n", enabled: true }, ["setEnabled", "n", true]],
    [{ type: "hostCheck", name: "box" }, ["check", "box"]],
    [{ type: "inspect", turnId: "t" }, ["inspect", "t"]],
    [{ type: "openFile", workerId: "be", kind: "soul" }, ["openFile", "be", "soul"]],
    [{ type: "setAutonomy", workerId: "be", mode: "full" }, ["setAutonomy", "be", "full"]],
    [{ type: "openConfig" }, ["openConfig"]],
    [{ type: "getSettings" }, ["settings", undefined]],
    [{ type: "setSetting", key: "k", value: 1 }, ["settings", { key: "k", value: 1 }]],
    [{ type: "resetSetting", key: "k" }, ["settings", { key: "k", reset: true }]],
  ];
  for (const [m, want] of cases) { done.length = 0; p.vm.onMessage(m); assert.deepEqual(done, [want], JSON.stringify(m)); }
  p.vm.onMessage({ type: "runSchedule", id: "busy" }); assert.match(p.said.at(-1)!, /^info .*busy/);
  p.vm.onMessage({ type: "getProfile", workerId: "be" }); assert.equal(p.got.at(-1).type, "profile");
  for (const [m, c] of [[{ type: "newSkill" }, "newSkill"], [{ type: "initConfig" }, "init"], [{ type: "takeOver" }, "takeOver"], [{ type: "reportIssue" }, "reportIssue"], [{ type: "reloadWindow" }, "reloadWindow"], [{ type: "telegramAction", action: "pair" }, "telegram.pair"]] as const) { p.vm.onMessage(m); assert.equal(p.ran.at(-1), c); }
  p.vm.dispose();
});

test("view model: rubbish from the page does nothing, and without handlers nobody can switch to Full", () => {
  const s = setup(), p = s.open(), n = p.got.length;
  const before = s.room.snapshot().messages.length;
  for (const m of [null, undefined, 1, "x", {}, { type: "constructor" }, { type: "send" }, { type: "send", text: "   " }, { type: "telegramAction", action: "constructor" }, { type: "telegramAction", action: { a: 1 } },
    { type: "openFile", workerId: "be", kind: "../../etc" }, { type: "setRange", range: "for ever" }, { type: "allowBudget", account: "nope" }, { type: "setAutonomy", workerId: "be", mode: "full" }, { type: "getSettings" }, { type: "inspect", turnId: { toString: 1 } }, { type: "stop", workerId: { toString: 1 } }]) p.vm.onMessage(m);
  assert.deepEqual([p.got.length, p.ran.length, s.room.snapshot().messages.length], [n, 0, before]);
  assert.notEqual(s.room.autonomyOf("be"), "full");
  p.vm.dispose();
});

test("view model: before a room there is a start page, and a room held elsewhere says by whom", () => {
  const got: any[] = [];
  const vm = new ViewModel({ post: (m) => got.push(m), warn() {}, info() {} });
  vm.onMessage({ type: "ready" }); vm.onMessage({ type: "send", text: "x" }); vm.onMessage({ type: "takeOver" });
  assert.deepEqual(got, [{ type: "init", state: null }]);
  vm.attachLocked({ token: "t", pid: 7, host: "h", startedAt: 1, heartbeat: 1 });
  got.length = 0; vm.onMessage({ type: "ready" });
  assert.deepEqual(got.map((m) => m.type), ["init", "locked"]);
});

test("chat page: strict CSP; the bridge script comes first and only when there is one", () => {
  const o = { css: "/a.css", view: "/view.js", js: "/main.js", styleSrc: "'self'" };
  const plain = chatPage(o), web = chatPage({ ...o, bridge: "/bridge.js", connectSrc: "wss://x.example" });
  const csp = (h: string) => /Content-Security-Policy" content="([^"]+)"/.exec(h)![1].replace(/nonce-[^']+/, "N");
  assert.equal(csp(plain), "default-src 'none'; style-src 'self'; script-src 'N';");
  assert.equal(csp(web), "default-src 'none'; style-src 'self'; script-src 'N'; connect-src wss://x.example;");
  assert.ok(!plain.includes("bridge") && web.indexOf("/bridge.js") > 0 && web.indexOf("/bridge.js") < web.indexOf("/view.js"));
  assert.notEqual(/nonce="([^"]+)"/.exec(plain)![1], /nonce="([^"]+)"/.exec(web)![1]);
});
