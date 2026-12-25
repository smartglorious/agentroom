import { join } from "node:path";
import { RemoteAdapter } from "../adapters/remote";
import type { PriceTable } from "../adapters/codex";
import type { AgentAdapter } from "../adapters/types";
import { DeviceTokenStore, LocalApiServer } from "../api/local";
import { ContextBroker } from "../context/broker";
import { RoomGatewayRuntime } from "../gateway/runtime";
import { AGENTROOM_TOOL_MANIFESTS, DurableToolGateway, ToolManifestRegistry } from "../gateway/tools";
import { AgentRoomMcp } from "../mcp/server";
import { HybridMemoryRepository } from "../memory/repository";
import { HostManager, type ManagerDeps } from "../remote/host";
import { PersistentApprovalStore } from "../security/approvals";
import { type StorageBootstrapResult, type StorageMode, prepareStorage } from "../storage/bootstrap";
import { SqliteToolReceiptStore } from "../storage/tool-receipts";
import { DurableTurnQueue } from "../storage/turn-queue";
import { CronEngine } from "./cron";
import { tr } from "./i18n";
import { TurnInspector } from "./inspector";
import { IssueStore } from "./issues";
import { MemoryStore } from "./memory";
import { type AgentRoomPlugin, PluginManager } from "./plugins";
import { Room, type RoomDeps } from "./room";
import { Scheduler } from "./scheduler";
import { SkillDrafts, SkillRegistry, checkWorkerSkills, skillSources } from "./skills";
import { RoomStore } from "./store";
import { type RoomConfig, SYSTEM } from "./types";
import { UsageStore } from "./usage";
import { VERSION } from "./version";
import { WebhookHandler, WebhookServer } from "./webhooks";
import { ensureWorktree, localBase } from "./worktree";

/** Values read once, when the room starts. */
export interface RoomHostSettings {
  storageMode: StorageMode;
  maxAgentHops: number;
  contextMessages: number;
  memoryBudgetChars: number;
  agentDebounceMs: number;
  inspectorKeepTurns: number;
  hookPort: number;
}

export interface RoomHostDeps {
  /** The project folder (the one that contains .agentroom). The caller holds its RoomLock. */
  root: string;
  home: string;
  env?: NodeJS.ProcessEnv;
  config: RoomConfig;
  settings: RoomHostSettings;
  adapters: { claude: AgentAdapter; codex: AgentAdapter };
  prices: () => PriceTable;
  /** The owner's choices. They come from whoever runs the host, never from the repository (see docs/AUTONOMY.md, docs/CHECKS.md). */
  autonomyStore: NonNullable<RoomDeps["autonomyStore"]>;
  checks: NonNullable<RoomDeps["checks"]>;
  planProbe?: RoomDeps["planProbe"];
  planPollMs?: RoomDeps["planPollMs"];
  /** How to reach the machines in `hosts:`: the runner file for ssh, or another transport (see remote/ws-hub.ts). */
  remote?: Pick<ManagerDeps, "runner" | "confirm" | "spawnerFor">;
  plugins?: AgentRoomPlugin[];
  /** Serve the loopback API; the file keeps its device token. */
  localApi?: { tokenFile: string };
  /** Just before a schedule's message is posted. */
  onSchedule?: (scheduleId: string, workerId: string, taskId: string, notify: boolean) => void;
  log?: (text: string) => void;
}

export interface RoomHost {
  room: Room;
  config: RoomConfig;
  cron: CronEngine;
  mcp: AgentRoomMcp;
  usage: UsageStore;
  inspector: TurnInspector;
  plugins: PluginManager;
  hosts?: HostManager;
  hooks?: WebhookHandler;
  /** Undefined when there are no webhooks, or when the port could not be opened (`hookError` says why). */
  hookServer?: WebhookServer;
  hookError?: string;
  localApi?: LocalApiServer;
  storage: StorageBootstrapResult;
  /** Queued messages of an earlier run that were put back. */
  recovered: number;
  /** Skills that are missing or broken. */
  problems: string[];
  /** Stops everything the host started. Safe to call twice. Releasing the RoomLock is the caller's. */
  dispose(): void;
}

/** Builds a running room out of a project folder. VS Code and the daemon both start their room here, and nothing in it knows which one it is. */
export async function createRoomHost(d: RoomHostDeps): Promise<RoomHost> {
  const { root, home, config, settings: s } = d;
  const env = d.env ?? process.env;
  const log = d.log ?? (() => {});
  const disposers: (() => void)[] = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const f of disposers.reverse()) { try { f(); } catch { /* shutting down */ } }
  };

  try {
    const agentroomDir = join(root, ".agentroom");
    const stateDir = join(agentroomDir, "state");
    const storage = await prepareStorage(root, stateDir, s.storageMode);
    const db = storage.connection, workspaceId = storage.workspaceId;
    if (db) disposers.push(() => { void db.close(); });
    const durable = db && workspaceId ? { db, workspaceId } : undefined;

    const store = new RoomStore(stateDir);
    const skills = new SkillRegistry(skillSources(root, home));
    const usage = new UsageStore(stateDir);
    const inspector = new TurnInspector(stateDir, s.inspectorKeepTurns);
    const issues = new IssueStore(join(stateDir, "issues.json"), { version: VERSION, platform: process.platform, node: process.version, scrub: [[root, "<project>"], [home, "~"]] });
    const plugins = new PluginManager(d.plugins);

    let hosts: HostManager | undefined;
    if (config.hosts.length) {
      hosts = new HostManager(config.hosts, { ...d.remote, prices: d.prices, log, onRunnerUpload: (h) => log(tr("[{h}] đã cài runner mới", { h })) });
      disposers.push(() => hosts!.closeAll());
    }

    const server: { current?: AgentRoomMcp } = {};
    const approvals = durable && new PersistentApprovalStore(durable.db);
    const room = new Room({
      config,
      store,
      remote: hosts ? new RemoteAdapter(hosts) : undefined,
      adapters: d.adapters,
      scheduler: new Scheduler(),
      options: { maxAgentHops: s.maxAgentHops, contextMessages: s.contextMessages, memoryBudgetChars: s.memoryBudgetChars, agentDebounceMs: s.agentDebounceMs },
      memory: new MemoryStore(agentroomDir),
      skills,
      skillDrafts: new SkillDrafts(join(agentroomDir, "skills")),
      pluginDir: join(agentroomDir, ".plugin"),
      usage,
      inspector,
      resolveCwd: (w) => ensureWorktree(localBase(root, w), w, plugins.branchName(w.id)),
      mcpUrl: (id) => server.current!.urlFor(id),
      autonomyStore: d.autonomyStore,
      home,
      issues,
      plugins,
      turnQueue: durable && new DurableTurnQueue(durable.db, durable.workspaceId),
      contextBroker: db && new ContextBroker(db),
      hybridMemory: durable && { repository: new HybridMemoryRepository(durable.db), workspaceId: durable.workspaceId },
      modelGateway: durable && new RoomGatewayRuntime({ ...durable, config, adapters: d.adapters, prices: d.prices }),
      approvalPersistence: durable && approvals ? {
        request: (input) => approvals.request({ workspaceId: durable.workspaceId, ...input, scope: "once" }),
        decide: (id, action, allow, reason, at) => approvals.decide(id, action, allow, reason, at),
        pending: (at) => approvals.pending(durable.workspaceId, at),
      } : undefined,
      planProbe: d.planProbe,
      planPollMs: d.planPollMs,
      checks: d.checks,
    });
    disposers.push(() => plugins.dispose());
    disposers.push(() => room.plan?.stop());
    disposers.push(() => room.stopAll());
    await room.initializeHybridMemory();
    await room.initializePersistentApprovals();
    room.plan?.start();
    // Before anything can run: a plugin's guard has to see the turns that are recovered below.
    plugins.activate({ room, config, root, log: (t) => log(`[plugin] ${t}`) });

    const mcp = (server.current = new AgentRoomMcp(room, db ? new DurableToolGateway(new ToolManifestRegistry(AGENTROOM_TOOL_MANIFESTS), new SqliteToolReceiptStore(db)) : undefined));
    disposers.push(() => mcp.dispose());
    await mcp.start();
    const recovered = await room.recoverDurableTurns();

    let localApi: LocalApiServer | undefined;
    if (d.localApi) {
      const token = new DeviceTokenStore(d.localApi.tokenFile);
      token.loadOrCreate();
      localApi = new LocalApiServer({ room, token: () => token.loadOrCreate() });
      disposers.push(() => localApi!.dispose());
      await localApi.start();
    }

    const cron = new CronEngine({
      schedules: config.schedules,
      workerIds: config.workers.map((w) => w.id),
      now: Date.now,
      load: () => store.loadSchedules(),
      save: (x) => store.saveSchedules(x),
      isBusy: (w, prefix) => room.isActive(`${w}:${prefix}`),
      fire: (sch, workerId, taskId) => {
        d.onSchedule?.(sch.id, workerId, taskId, !!sch.notify);
        if (sch.builtin === "consolidate-memory") room.consolidateMemory(workerId, taskId);
        else room.post(SYSTEM, tr("@{workerId} [lịch {id}] {prompt}", { workerId, id: sch.id, prompt: sch.prompt }), { taskId, to: [workerId] });
      },
    });
    disposers.push(() => cron.stop());
    cron.start();

    // Webhooks (127.0.0.1 only).
    let hooks: WebhookHandler | undefined, hookServer: WebhookServer | undefined, hookError: string | undefined;
    if (config.webhooks.length) {
      hooks = new WebhookHandler(config.webhooks, {
        env: (n) => env[n],
        now: Date.now,
        trigger: (def, text, taskId) => room.post(SYSTEM, `@${def.worker} ${text}`, { taskId, to: [def.worker], readOnly: def.readOnly || undefined }),
      });
      const srv = new WebhookServer(hooks, s.hookPort);
      try {
        await srv.start();
        hookServer = srv;
        disposers.push(() => srv.dispose());
      } catch (e) { hookError = e instanceof Error ? e.message : String(e); }
    }

    const problems = [...checkWorkerSkills(config.workers, skills), ...skills.problems.map((p) => `${p.dir}: ${p.message}`)];
    return { room, config, cron, mcp, usage, inspector, plugins, hosts, hooks, hookServer, hookError, localApi, storage, recovered, problems, dispose };
  } catch (e) {
    dispose();
    throw e;
  }
}

/** One line about the SQLite state, or undefined in `legacy` mode. */
export function storageReport(r: StorageBootstrapResult): string | undefined {
  if (r.error) return `Storage verify failed; using legacy files: ${r.error}`;
  if (!r.verification) return undefined;
  return r.active === "durable"
    ? `SQLite durable execution enabled (${r.verification.ledgerRecords} legacy records verified).`
    : `SQLite shadow verified (${r.verification.ledgerRecords} records); legacy files remain authoritative.`;
}
