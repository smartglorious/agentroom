import { test } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { type Socket, connect as tcp, createServer as tcpServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessLike } from "../src/remote/host";
import { WebSocket } from "ws";
import type { TurnRequest } from "../src/adapters/types";
import { SAMPLE_CONFIG, parseConfig } from "../src/core/config";
import { RateLimitError } from "../src/core/scheduler";
import type { HostDef } from "../src/core/types";
import { HostManager } from "../src/remote/host";
import { type HubOptions, RunnerHub } from "../src/remote/ws-hub";
import { checkHubUrl } from "../src/remote/ws-runner";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, what: string, ms = 8000) => { for (const t = Date.now(); !ok(); await sleep(10)) if (Date.now() - t > ms) throw new Error(`timed out: ${what}`); };
const tmp = () => mkdtempSync(join(tmpdir(), "ws-"));
const RUNNER = join(__dirname, "fake-runner.mjs");
const spec: HostDef = { name: "box", ssh: "sandbox", connectTimeoutSec: 15 };
const cfg = parseConfig(SAMPLE_CONFIG);
const worker = { ...cfg.workers.find((w) => w.id === "be")!, worktree: false };

function request(prompt: string, base: string, over: Partial<TurnRequest> = {}) {
  const activity: string[] = [];
  const req: TurnRequest = { worker, account: cfg.accounts[0], cwd: "(remote)", systemAppend: "SYS", mcpUrl: "http://127.0.0.1:1/none", signal: new AbortController().signal,
    remote: { host: "box", base, skills: [] }, onActivity: (t) => activity.push(t), approve: async () => true, prompt, ...over };
  return { req, activity };
}

/** A hub, a TCP relay in front of it that can be cut, and a way to start real runner processes. */
async function setup(o: HubOptions = {}) {
  const logs: string[] = [];
  const hub = new RunnerHub({ graceMs: 5000, log: (t) => logs.push(t), ...o });
  const server: Server = createServer((_q, s) => { s.statusCode = 404; s.end(); });
  hub.attach(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  let down = false; const open = new Set<Socket>();
  const relay = tcpServer((c) => {
    if (down) return void c.destroy();
    const u = tcp(port, "127.0.0.1"); open.add(c); open.add(u);
    for (const [x, y] of [[c, u], [u, c]] as const) { x.pipe(y); x.on("error", () => undefined); x.on("close", () => { open.delete(x); y.destroy(); }); }
  });
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
  const url = `ws://127.0.0.1:${(relay.address() as AddressInfo).port}/runner`;
  const home = tmp(); const procs: ChildProcess[] = [];
  const start = (token: string) => {
    const p = spawn(process.execPath, [RUNNER], { env: { ...process.env, AR_HUB_URL: url, AR_RUNNER_TOKEN: token, AR_TEST_HOME: home }, stdio: ["ignore", "ignore", "pipe"] });
    procs.push(p); return p;
  };
  const hosts = new HostManager([spec], { spawnerFor: (s) => hub.transport(s.name), log: (t) => logs.push(t) });
  return {
    hub, hosts, start, url, port, logs, base: tmp(),
    cut: () => { down = true; for (const s of open) s.destroy(); }, heal: () => { down = false; },
    close: async () => { hosts.closeAll(); hub.close(); for (const p of procs) p.kill("SIGKILL"); for (const s of open) s.destroy(); relay.close(); server.closeAllConnections(); server.close(); },
  };
}

test("socket runner: every kind of turn ends exactly as over a pipe", { timeout: 60_000 }, async () => {
  const s = await setup();
  const pipe = new HostManager([spec], { spawnerFor: () => ({ spawn: () => spawn(process.execPath, [RUNNER], { env: { ...process.env, AR_TEST_HOME: tmp() } }) as unknown as ProcessLike }) });
  try {
    s.start(s.hub.issue("box"));
    const run = async (h: HostManager, prompt: string, over: Partial<TurnRequest> = {}) => {
      const { req, activity } = request(prompt, s.base, over);
      try { const r = await h.runTurn(req); return { text: r.text, session: r.sessionId, usage: r.usage, activity }; }
      catch (e) { return { error: (e as Error).message, rate: e instanceof RateLimitError ? e.retryAfterMs : undefined, activity }; }
    };
    const abort = () => { const c = new AbortController(); setTimeout(() => c.abort(), 100); return { signal: c.signal }; };
    const cases: [string, (() => Partial<TurnRequest>)?][] = [["[ACT] xin chào"], ["[APPROVE]"], ["[APPROVE]", () => ({ approve: async () => ({ allow: false, reason: "không" }) })], ["[ECHO]"], ["[FAIL]"], ["[RATE]"], ["[SLEEP]", abort], ["[BADMCP]"], ["[AUTONOMY]", () => ({ autonomy: "auto" })]];
    for (const [p, over] of cases) assert.deepEqual(await run(s.hosts, p, over?.()), await run(pipe, p, over?.()), p);
    const def = { command: [process.execPath, "-e", "console.log('đạt')"], timeoutSec: 20 };
    const r = await s.hosts.runCheck({ host: "box", base: s.base, worker }, "test", def, new AbortController().signal);
    assert.equal(r.status, "passed"); assert.match(r.output, /đạt/);
  } finally { pipe.closeAll(); await s.close(); }
});

test("socket runner: a turn that waits for the owner survives an outage and gets the answer", { timeout: 30_000 }, async () => {
  const s = await setup();
  try {
    s.start(s.hub.issue("box"));
    let asked = 0, answer!: (ok: boolean) => void;
    const { req } = request("[APPROVE]", s.base, { approve: () => { asked++; return new Promise<boolean>((r) => (answer = r)); } });
    const turn = s.hosts.runTurn(req);
    await until(() => asked === 1, "approval");
    s.cut(); await until(() => !s.hub.connected("box"), "cut");
    answer(true);                                  // answered while nobody is connected
    await sleep(700); s.heal();
    assert.equal((await turn).text, "approved");
    assert.equal(asked, 1, "the card was not shown twice");
    assert.equal(s.hosts.statuses()[0].state, "ready");
  } finally { await s.close(); }
});

test("socket runner: a result produced during the outage arrives once; an outage past the limit fails the turn, and the next one works", { timeout: 30_000 }, async () => {
  // Longer than the runner's waits between attempts (0.5 s, then 1 s), as the real 60 s is.
  const s = await setup({ graceMs: 3000 });
  try {
    s.start(s.hub.issue("box"));
    await s.hosts.check();
    const { req } = request("[SLOW] việc", s.base);
    const slow = s.hosts.runTurn(req);
    await sleep(100); s.cut(); await sleep(500); s.heal();
    assert.match((await slow).text, /^ok:/);
    const { req: never } = request("[SLEEP]", s.base);
    const lost = assert.rejects(s.hosts.runTurn(never), /kết nối của runner bị đóng \(the connection did not come back in time\)/);
    await sleep(100); s.cut(); await lost; s.heal();
    assert.match((await s.hosts.runTurn(request("lại", s.base).req)).text, /^ok:lại/, "same process, new session");
  } finally { await s.close(); }
});

test("socket runner: the room may start over while the runner stays", { timeout: 30_000 }, async () => {
  const s = await setup();
  try {
    s.start(s.hub.issue("box"));
    assert.match((await s.hosts.runTurn(request("một", s.base).req)).text, /^ok:/);
    s.hosts.closeAll();
    assert.match((await s.hosts.runTurn(request("hai", s.base).req)).text, /^ok:/);
  } finally { await s.close(); }
});

test("socket runner: a wrong, revoked or already used token is refused, and the runner that owns it is not disturbed", { timeout: 30_000 }, async () => {
  const s = await setup();
  try {
    const token = s.hub.issue("box");
    const code = (p: ChildProcess) => new Promise<number | null>((r) => p.once("exit", r));
    assert.equal(await code(s.start("x".repeat(43))), 1);
    const owner = s.start(token);
    assert.match((await s.hosts.runTurn(request("một", s.base).req)).text, /^ok:/);
    assert.equal(await code(s.start(token)), 1, "a second process with the same token");
    assert.ok(s.logs.some((l) => /second process/.test(l)));
    assert.match((await s.hosts.runTurn(request("hai", s.base).req)).text, /^ok:/);
    const gone = code(owner);
    const next = s.hub.issue("box");
    assert.equal(await gone, 1, "a new token ends the old runner");
    s.start(next);
    assert.match((await s.hosts.runTurn(request("ba", s.base).req)).text, /^ok:/);
    assert.ok(!s.logs.join("\n").includes(token), "no token in the log");
  } finally { await s.close(); }
});

test("hub: web pages, other paths and connections that say nothing useful get nowhere", { timeout: 20_000 }, async () => {
  const s = await setup({ helloTimeoutMs: 200 });
  try {
    s.hub.issue("box");
    const code = (send?: string, url = s.url, headers = {}) => new Promise<number>((r) => {
      const w = new WebSocket(url, { headers }); w.on("open", () => { if (send) w.send(send); }); w.on("close", (c) => r(c)); w.on("error", () => undefined);
    });
    assert.equal(await code(), 4400, "silent");
    assert.equal(await code("rubbish"), 4400);
    assert.equal(await code('{"k":"data","seq":1,"line":"x"}'), 4400, "data before hello");
    assert.equal(await code(undefined, s.url, { Origin: "https://evil.example" }), 1006, "a browser");
    assert.equal(s.hub.connected("box"), false);
  } finally { await s.close(); }
});

test("runner: the hub address must be encrypted unless it is this machine", () => {
  assert.equal(checkHubUrl("wss://hub.example/runner"), "wss://hub.example/runner");
  assert.ok(checkHubUrl("ws://127.0.0.1:9/runner")); assert.ok(checkHubUrl("ws://hub:9/runner", true));
  for (const u of ["ws://hub.example/runner", "http://hub.example", "https://127.0.0.1", "nope"]) assert.throws(() => checkHubUrl(u), /AR_HUB_URL/, u);
});
