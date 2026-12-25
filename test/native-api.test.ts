import { test } from "node:test";
import assert from "node:assert/strict";
import { buildClaudeOptions } from "../src/adapters/claude";
import { codexOptions } from "../src/adapters/codex";
import type { TurnRequest } from "../src/adapters/types";
import { parseConfig } from "../src/core/config";
import { RateLimitError, Scheduler } from "../src/core/scheduler";
import { wireAccount } from "../src/remote/host";
import { Fake, idle, makeRoom } from "./helpers";

process.env.GW_TOKEN = "gateway-token";
const CFG = (native: string) => `accounts:
  main: { provider: claude }
  gw: { provider: claude, baseUrl: "https://gw.example/anthropic", authTokenEnv: GW_TOKEN${native} }
workers:
  - { id: lead, name: Lan, role: Lead, account: main, coordinator: true, model: claude-sonnet-5-6, fallback: [gw] }
  - { id: be, name: Minh, role: Backend, account: gw, levels: { high: { model: claude-opus-5-5, effort: high } } }
`;
const NATIVE = ", nativeApi: true";
const settle = (room: import("../src/core/room").Room) => new Promise<void>((r) => setTimeout(r, 40)).then(() => idle(room));

test("nativeApi: a gateway to the provider gets the effort; another endpoint still does not", async () => {
  for (const [native, effort] of [[NATIVE, "high"], ["", undefined]] as const) {
    const fake = new Fake(() => ({ sessionId: "s", text: "ok" }));
    const r = makeRoom(fake, { config: parseConfig(CFG(native)) });
    r.room.createTask("lead", { title: "x", assignee: "be", level: "high" });
    await idle(r.room);
    const c = fake.calls[0];
    assert.deepEqual([c.worker.id, c.worker.model, c.effort], ["be", "claude-opus-5-5", effort]);
    assert.equal(buildClaudeOptions({ ...c, effort: "high" }, undefined, new AbortController()).effort, effort);
  }
});

test("nativeApi: a fallback through the gateway keeps the worker's model", async () => {
  for (const [native, model] of [[NATIVE, "claude-sonnet-5-6"], ["", undefined]] as const) {
    const fake = new Fake((req: TurnRequest) => { if (req.account.id === "main") throw new RateLimitError("limit", 3_600_000); return { sessionId: "s", text: "ok" }; });
    const r = makeRoom(fake, { config: parseConfig(CFG(native)), scheduler: new Scheduler({ baseBackoffMs: 3_600_000 }) });
    r.room.post("user", "@lead chào");
    await settle(r.room);
    assert.deepEqual(fake.calls.map((c) => [c.account.id, c.worker.model]), [["main", "claude-sonnet-5-6"], ["gw", model]]);
  }
});

test("nativeApi: needs baseUrl, and reaches a remote host", () => {
  assert.throws(() => parseConfig(`accounts: { a: { provider: claude, nativeApi: true } }\nworkers: [{ id: be, name: B, role: R, account: a }]\n`), /nativeApi chỉ dùng cùng baseUrl/);
  assert.equal(wireAccount(parseConfig(CFG(NATIVE)).accounts[1]).nativeApi, true);
  assert.equal(wireAccount(parseConfig(CFG("")).accounts[1]).nativeApi, undefined);
});

test("codex: baseUrl and its token go to the SDK, no OpenAI key does; without the token it refuses", () => {
  const save = { ...process.env };
  process.env.OPENAI_API_KEY = "sk-real"; process.env.CODEX_API_KEY = "sk-real-too";
  try {
    const [gw, plain] = parseConfig(`accounts:\n  gw: { provider: codex, baseUrl: "https://gw.example/v1", authTokenEnv: GW_TOKEN }\n  me: { provider: codex }\nworkers: [{ id: be, name: B, role: R, account: gw }]\n`).accounts;
    const o = codexOptions(gw, "http://127.0.0.1:1/x");
    assert.deepEqual([o.baseUrl, o.apiKey, o.env!.OPENAI_API_KEY, o.env!.CODEX_API_KEY], ["https://gw.example/v1", "gateway-token", undefined, undefined]);
    const p = codexOptions(plain, "http://127.0.0.1:1/x");
    assert.deepEqual([p.baseUrl, p.apiKey, "baseUrl" in p, p.env!.OPENAI_API_KEY], [undefined, undefined, false, "sk-real"]);
    delete process.env.GW_TOKEN;
    assert.throws(() => codexOptions(gw, "http://127.0.0.1:1/x"), /GW_TOKEN/);
  } finally { process.env.GW_TOKEN = "gateway-token"; for (const k of ["OPENAI_API_KEY", "CODEX_API_KEY"]) { if (save[k] === undefined) delete process.env[k]; else process.env[k] = save[k]; } }
});
