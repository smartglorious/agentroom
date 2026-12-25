import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { parseConfig } from "../src/core/config";
import { type RoomHost, type RoomHostDeps, createRoomHost as create, storageReport } from "../src/core/host";
import type { AgentRoomPlugin } from "../src/core/plugins";
import type { ProcessLike } from "../src/remote/host";
import { Runner } from "../src/remote/runner";
import { ensureWorktree } from "../src/core/worktree";
import { scripted } from "./remote-fakes";
import { Fake, idle } from "./helpers";

// A test that fails must still stop its room, or its servers keep this process alive and the whole run hangs instead of failing.
const started: RoomHost[] = [];
const createRoomHost = async (d: RoomHostDeps) => { const h = await create(d); started.push(h); return h; };
afterEach(() => { for (const h of started.splice(0)) h.dispose(); });

const YAML = `accounts: { c: { provider: claude } }
workers:
  - { id: lead, name: Lan, role: Lead, account: c, coordinator: true }
  - { id: be, name: Minh, role: Backend, account: c }
schedules: [{ id: nightly, worker: be, cron: "0 3 * * *", prompt: "dọn dẹp", notify: true }]
webhooks: [{ id: ci, worker: be, prompt: "xem {{body}}", secretEnv: NONE }]
`;
function deps(over: Partial<RoomHostDeps> = {}, yaml = YAML) {
  const root = mkdtempSync(join(tmpdir(), "host-")), home = mkdtempSync(join(tmpdir(), "hosth-"));
  mkdirSync(join(root, ".agentroom"), { recursive: true });
  writeFileSync(join(root, ".agentroom", "workers.yaml"), yaml);
  const fake = new Fake((r) => `xong ${r.worker.id}`), logs: string[] = [], modes = new Map<string, "manual" | "auto" | "full">();
  const d: RoomHostDeps = {
    root, home, config: parseConfig(yaml), adapters: { claude: fake, codex: fake }, prices: () => ({}), checks: () => ({}), log: (t) => logs.push(t),
    settings: { storageMode: "legacy", maxAgentHops: 6, contextMessages: 30, memoryBudgetChars: 12_000, agentDebounceMs: 0, inspectorKeepTurns: 10, hookPort: 0 },
    autonomyStore: { get: (id) => modes.get(id), set: (id, m) => void modes.set(id, m) }, ...over,
  };
  return { d, fake, logs, modes, root };
}

test("room host: builds a working room, tells about schedules before they post, and stops cleanly twice", async () => {
  const fired: unknown[] = [];
  const { d, fake, modes } = deps({ onSchedule: (...a) => fired.push([a[0], a[1], a[3], h.room.snapshot().messages.length]) });
  const h = await createRoomHost(d);
  h.room.post("user", "@be chào");
  await idle(h.room);
  assert.deepEqual(fake.calls.map((c) => c.worker.id), ["be"]);
  assert.match(fake.calls[0].mcpUrl, /^http:\/\/127\.0\.0\.1:\d+\//);
  const before = h.room.snapshot().messages.length;
  h.cron.runNow("nightly");
  await idle(h.room);
  assert.deepEqual(fired, [["nightly", "be", true, before]]);
  h.room.setAutonomy("be", "auto");
  assert.equal(modes.get("be"), "auto", "the injected store decides");
  assert.equal(h.localApi, undefined, "the loopback API is only opened when asked for");
  assert.equal(storageReport(h.storage), undefined);
  h.dispose(); h.dispose();
  await assert.rejects(fetch(h.mcp.urlFor("be")), "the tool server is closed");
});

test("room host: durable storage and the loopback API are wired in; a second start works on the same folder", async () => {
  const { d, root } = deps();
  const o = { ...d, settings: { ...d.settings, storageMode: "durable" as const }, localApi: { tokenFile: join(root, "token") } };
  for (let i = 0; i < 2; i++) {
    const h = await createRoomHost(o);
    assert.equal(h.storage.active, "durable", h.storage.error);
    assert.match(storageReport(h.storage)!, /durable execution enabled/);
    h.room.post("user", "@be chào"); await idle(h.room);
    assert.equal((await fetch(`${h.localApi!.url()}/state`)).status, 401);
    h.dispose();
  }
});

test("room host: a webhook port in use is reported, not fatal; a failure to start leaves nothing running", async () => {
  const taken = createServer(); await new Promise<void>((r) => taken.listen(0, "127.0.0.1", r));
  const { d } = deps();
  const h = await createRoomHost({ ...d, settings: { ...d.settings, hookPort: (taken.address() as AddressInfo).port } });
  assert.equal(h.hookServer, undefined); assert.match(h.hookError!, /EADDRINUSE/);
  h.dispose(); taken.close();
  let stopped = 0;
  const plugin: AgentRoomPlugin = { id: "p", activate: () => () => { stopped++; } };
  const bad = deps({ plugins: [plugin], localApi: { tokenFile: "\0" } });
  await assert.rejects(createRoomHost(bad.d));
  assert.equal(stopped, 1, "what had started was stopped");
});

test("room host: another transport can reach the machines in hosts:", async () => {
  // `~` is the far machine's home. (A Windows path would not do: hosts are POSIX, and the config refuses `C:\\…`.)
  const far = mkdtempSync(join(tmpdir(), "far-"));
  mkdirSync(join(far, "app"));
  const yaml = `hosts: { box: { ssh: sandbox, repo: ~/app } }
accounts: { c: { provider: claude, host: box } }
workers: [{ id: be, name: Minh, role: Backend, account: c, coordinator: true }]
`;
  const spawn = (): ProcessLike => {
    const stdin = new PassThrough(), stdout = new PassThrough();
    void new Runner(stdin, stdout, { home: far, ensureWorktree, makeAdapter: () => scripted, info: { node: "22", platform: "linux", arch: "x64", hostname: "box", home: far } }).run();
    return { stdin, stdout, stderr: new PassThrough(), kill: () => stdin.end(), on: () => undefined };
  };
  const { d, fake } = deps({ remote: { spawnerFor: () => ({ via: "socket", spawn }) } }, yaml);
  const h = await createRoomHost(d);
  h.room.post("user", "@be xin chào"); await idle(h.room);
  assert.ok(h.room.snapshot().messages.some((m) => m.from === "be" && /ok:/.test(m.text)), JSON.stringify(h.room.snapshot().messages.map((m) => m.text)));
  assert.equal(fake.calls.length, 0, "nothing ran on this machine");
  h.dispose();
});
