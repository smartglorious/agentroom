import { tr } from "../core/i18n";
import type { CronEngine } from "../core/cron";
import type { LockInfo } from "../core/lock";
import type { Room } from "../core/room";
import type { RoomConfig } from "../core/types";
import type { UsageRange, UsageStore } from "../core/usage";
import type { WebhookHandler } from "../core/webhooks";
import type { HostManager } from "../remote/host";
import type { PluginManager } from "../core/plugins";
import type { TelegramPanel } from "./telegramPanel";
import type { AgentRoomApiClient } from "../api/client";
import type { SettingsPayload } from "./settings";

/** Messages the page sends. */
export type FromWebview =
  | { type: "ready" }
  | { type: "reportIssue" }
  | { type: "send"; text: string; replyTo?: string }
  | { type: "answerOption"; messageId: string; optionId: string }
  | { type: "approve"; id: string; allow: boolean }
  | { type: "stop"; workerId: string }
  | { type: "inspect"; turnId: string }
  | { type: "getProfile"; workerId: string }
  | { type: "openFile"; workerId: string; kind: string }
  | { type: "setRange"; range: string }
  | { type: "runSchedule"; id: string }
  | { type: "toggleSchedule"; id: string; enabled: boolean }
  | { type: "approveSkill"; name: string }
  | { type: "rejectSkill"; name: string }
  | { type: "allowBudget"; account: string }
  | { type: "copyHook"; id: string }
  | { type: "newSkill" }
  | { type: "initConfig" }
  | { type: "panelAction"; panel: string; action: string; values?: unknown }
  | { type: "hostCheck"; name?: string }
  | { type: "refreshPlans" }
  | { type: "setAutonomy"; workerId: string; mode: string }
  | { type: "takeOver" }
  | { type: "telegramAction"; action: string }
  | { type: "getSettings" }
  | { type: "setSetting"; key: string; value: unknown }
  | { type: "resetSetting"; key: string }
  | { type: "reloadWindow" }
  | { type: "openConfig" };

export interface ViewContext {
  room: Room;
  cron: CronEngine;
  hooks?: WebhookHandler;
  hookPort?: number;
  usage: UsageStore;
  config: RoomConfig;
  hosts?: HostManager;
  telegram?: TelegramPanel;
  plugins?: PluginManager;
  /** When present, user commands cross the authenticated loopback boundary. */
  apiClient?: AgentRoomApiClient;
  /** Storage mode the room started with (the setting may have changed since). Only editions with SQLite storage set it. */
  storage?: { requested: string; active: string; error?: string };
}

export interface ViewHandlers {
  inspect(turnId: string): Promise<void>;
  openFile(workerId: string, kind: "soul" | "memory" | "journal" | "team"): Promise<void>;
  copy(text: string): void;
  /** Switches a worker's autonomy; `full` is confirmed with the user here, never in the webview. */
  setAutonomy(workerId: string, mode: string): Promise<void>;
  /** Settings tab: reads, validates, confirms and writes the settings; always answers with the current state. */
  settings(change?: { key: string; value?: unknown; reset?: boolean }): Promise<SettingsPayload>;
  openConfig(): Promise<void>;
}

const RANGES: UsageRange[] = ["today", "7d", "30d"];
const FILE_KINDS = ["soul", "memory", "journal", "team"] as const;
const TELEGRAM_ACTIONS = ["setup", "pair", "unpair", "setPin", "disable"] as const;

/** A field that should be text; anything else (even an object that cannot become text) counts as missing. */
const text = (v: unknown) => (typeof v === "string" ? v : "");

/** Things the page can ask of the program around it. */
export type ViewCommand = "newSkill" | "init" | "takeOver" | "reportIssue" | "reloadWindow" | `telegram.${(typeof TELEGRAM_ACTIONS)[number]}`;

/** One open page: a VS Code webview or a browser tab. */
export interface ViewPort {
  post(msg: unknown): void;
  /** Shows this person a problem / a note, outside the chat. */
  warn(text: string): void;
  info(text: string): void;
  /** Not every program has these commands; without it they do nothing. */
  run?(command: ViewCommand): void;
}

/**
 * Everything between a room and one page that shows it, without knowing what displays the page. Several can show one room.
 * Give each its own `apiClient` (or none): a client remembers how far it has read.
 */
export class ViewModel {
  private ctx?: ViewContext;
  private range: UsageRange = "today";
  private locked?: LockInfo;
  private unsubscribe: (() => void)[] = [];

  constructor(private port: ViewPort, private handlers: Partial<ViewHandlers> = {}) {}

  /** Re-sends the worker list (e.g. after the user cancelled a mode change, so the selector snaps back). */
  refreshWorkers() { if (this.ctx) this.post({ type: "workers", workers: this.ctx.room.snapshot().workers }); }

  /** Another window already runs this room: show who, and offer to take over. */
  attachLocked(holder?: LockInfo) {
    this.attach(undefined);
    this.locked = holder ?? { token: "", pid: 0, host: "?", startedAt: 0, heartbeat: 0 };
    this.post({ type: "locked", holder: this.locked });
  }

  attach(ctx: ViewContext | undefined) {
    this.unsubscribe.forEach((u) => u());
    this.unsubscribe = [];
    this.ctx = ctx;
    this.locked = undefined;
    if (!ctx) return void this.post({ type: "init", state: null });
    const { room, cron, hooks, hosts, telegram, plugins } = ctx;
    const sub = <T extends unknown[]>(target: { on(e: never, h: never): unknown; off(e: never, h: never): unknown }, event: string, map: (...a: T) => unknown) => {
      const h = (...a: T) => this.post(map(...a));
      target.on(event as never, h as never);
      this.unsubscribe.push(() => target.off(event as never, h as never));
    };
    if (ctx.apiClient) {
      const abort = new AbortController();
      this.unsubscribe.push(() => abort.abort());
      void this.consumeApiEvents(ctx.apiClient, abort.signal);
    } else {
      sub(room, "message", (msg) => ({ type: "message", msg }));
      sub(room, "status", (status) => ({ type: "status", status }));
      sub(room, "approval", (req) => ({ type: "approval", req }));
      sub(room, "approvalResolved", (id) => ({ type: "approvalResolved", id }));
      sub(room, "tasks", (tasks) => ({ type: "tasks", tasks }));
      sub(room, "goal", (goal) => ({ type: "goal", goal }));
      sub(room, "usage", () => this.usagePayload());
    }
    sub(room, "drafts", (drafts) => ({ type: "drafts", drafts }));
    sub(room, "autonomy", () => ({ type: "workers", workers: room.snapshot().workers }));
    sub(room, "plan", () => ({ type: "plans", plans: room.plan?.list() ?? [], now: Date.now() }));
    sub(cron, "change", () => ({ type: "schedules", schedules: cron.statuses() }));
    if (hooks) sub(hooks, "call", () => this.hooksPayload());
    if (hosts) sub(hosts, "change", () => this.hostsPayload());
    if (telegram) sub(telegram, "change", () => this.telegramPayload());
    if (plugins) sub(plugins, "panels", () => ({ type: "panels", panels: plugins.panels() }));
    this.sendInit();
  }

  private initPayload(state = this.ctx!.room.snapshot()) {
    const c = this.ctx!;
    return { type: "init", state, usage: this.usagePayload(), schedules: c.cron.statuses(), hooks: this.hooksPayload(), hosts: this.hostsPayload(), telegram: this.telegramPayload(), panels: c.plugins?.panels() ?? [] };
  }

  private sendInit() {
    const c = this.ctx;
    if (!c) return;
    if (!c.apiClient) return void this.post(this.initPayload());
    void c.apiClient.state<ReturnType<Room["snapshot"]>>().then((state) => this.post(this.initPayload(state)))
      .catch(() => this.post(this.initPayload()));
  }

  private async consumeApiEvents(client: AgentRoomApiClient, signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await client.events((event) => {
          if (event.type === "reset") this.sendInit();
          else if (event.type === "message") this.post({ type: "message", msg: event.data });
          else if (event.type === "status") this.post({ type: "status", status: event.data });
          else if (event.type === "approval") this.post({ type: "approval", req: event.data });
          else if (event.type === "approval_resolved") this.post({ type: "approvalResolved", id: (event.data as { id?: unknown })?.id });
          else if (event.type === "tasks") this.post({ type: "tasks", tasks: event.data });
          else if (event.type === "goal") this.post({ type: "goal", goal: event.data });
          else if (event.type === "usage") this.post(this.usagePayload());
        }, signal);
      } catch { /* reconnect below; cursor replay prevents gaps */ }
      if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  private telegramPayload() {
    return { type: "telegram", status: this.ctx?.telegram?.status() };
  }

  private hostsPayload() {
    return { type: "hosts", hosts: this.ctx?.hosts?.statuses() ?? [] };
  }

  private usagePayload() {
    const c = this.ctx!;
    const snap = c.room.snapshot();
    return { type: "usage", range: this.range, summary: c.usage.summarize(this.range), accounts: snap.accounts, todayByWorker: snap.todayByWorker };
  }

  private hooksPayload() {
    const c = this.ctx!;
    const defs = c.hooks?.definitions() ?? [];
    return {
      type: "hooks",
      port: c.hookPort,
      hooks: defs.map((d) => ({
        id: d.id, worker: d.worker, readOnly: d.readOnly, maxPerHour: d.maxPerHour,
        url: c.hookPort ? `http://127.0.0.1:${c.hookPort}/hook/${d.id}` : undefined,
        status: !c.hookPort ? tr("cổng không mở được") : d.secretEnv ? (process.env[d.secretEnv] ? tr("bật (HMAC)") : tr("tắt: chưa đặt biến {env}", { env: d.secretEnv })) : tr("bật (không ký, chỉ để thử)"),
      })),
      calls: c.hooks?.history() ?? [],
    };
  }

  /** The page is closed: stop listening to the room. */
  dispose() {
    this.unsubscribe.forEach((u) => u());
    this.unsubscribe = [];
    this.ctx = undefined;
  }

  /** A message from the page. The page is not trusted: every field is checked or converted here. */
  onMessage(raw: unknown) {
    if (!raw || typeof raw !== "object") return;
    const m = raw as FromWebview;
    if (m.type === "ready") {
      if (this.ctx) return void this.sendInit();
      this.post({ type: "init", state: null });
      return void (this.locked && this.post({ type: "locked", holder: this.locked }));
    }
    if (m.type === "newSkill") return void this.port.run?.("newSkill");
    if (m.type === "initConfig") return void this.port.run?.("init");
    if (m.type === "takeOver") return void this.port.run?.("takeOver");
    // The Settings tab works without a running room (no project, or another window holds it).
    if (m.type === "getSettings") return void this.handlers.settings?.().then((p) => this.post(p));
    if (m.type === "setSetting") return void this.handlers.settings?.({ key: text(m.key), value: m.value }).then((p) => this.post(p));
    if (m.type === "resetSetting") return void this.handlers.settings?.({ key: text(m.key), reset: true }).then((p) => this.post(p));
    if (m.type === "reloadWindow") return void this.port.run?.("reloadWindow");
    if (m.type === "openConfig") return void this.handlers.openConfig?.();
    const c = this.ctx;
    if (!c) return;
    const room = c.room;
    switch (m.type) {
      case "panelAction": {
        const panel = text(m.panel), action = text(m.action);
        if (!c.plugins) break;
        void c.plugins.invokePanelAction(panel, action, m.values).then((r) => this.post({ type: "panelResult", panel, action, ...r }));
        break;
      }
      case "send": if (typeof m.text === "string" && m.text.trim()) {
        if (c.apiClient) void c.apiClient.post(m.text.trim(), undefined, m.replyTo).catch((e) => this.port.warn(String(e)));
        else room.post("user", m.text.trim(), typeof m.replyTo === "string" ? { replyTo: m.replyTo } : {});
      } break;
      case "answerOption":
        try { room.answerOption(text(m.messageId), text(m.optionId)); }
        catch (e) { this.port.warn(String(e instanceof Error ? e.message : e)); this.post({ type: "optionError", messageId: text(m.messageId) }); }
        break;
      case "approve": if (c.apiClient) void c.apiClient.request(`/approvals/${encodeURIComponent(text(m.id))}`, { method: "POST", body: JSON.stringify({ allow: !!m.allow }) }).catch((e) => this.port.warn(String(e))); else room.respondApproval(text(m.id), !!m.allow); break;
      case "stop": if (c.apiClient) void c.apiClient.command(text(m.workerId), "cancel").catch((e) => this.port.warn(String(e))); else room.stop(text(m.workerId)); break;
      case "reportIssue": void this.port.run?.("reportIssue"); break;
      case "inspect": void this.handlers.inspect?.(text(m.turnId)); break;
      case "getProfile": { const profile = room.profile(text(m.workerId)); if (profile) this.post({ type: "profile", profile }); break; }
      case "openFile": if ((FILE_KINDS as readonly string[]).includes(m.kind)) void this.handlers.openFile?.(text(m.workerId), m.kind as (typeof FILE_KINDS)[number]); break;
      case "setRange": if ((RANGES as string[]).includes(m.range)) { this.range = m.range as UsageRange; this.post(this.usagePayload()); } break;
      case "runSchedule": {
        try {
          const ok = c.cron.runNow(text(m.id));
          if (!ok) this.port.info(tr("Lịch \"{id}\" vẫn đang chạy lần trước nên chưa chạy thêm.", { id: text(m.id) }));
        } catch (e) { this.port.warn(String(e instanceof Error ? e.message : e)); }
        break;
      }
      case "toggleSchedule": c.cron.setEnabled(text(m.id), !!m.enabled); break;
      case "approveSkill": try { room.approveSkill(text(m.name)); } catch (e) { this.port.warn(String(e instanceof Error ? e.message : e)); } break;
      case "rejectSkill": room.rejectSkill(text(m.name)); break;
      case "allowBudget": if (c.config.accounts.some((a) => a.id === m.account)) room.allowBudgetToday(m.account); break;
      case "telegramAction": {
        const action = TELEGRAM_ACTIONS.find((x) => x === m.action);
        if (action) this.port.run?.(`telegram.${action}`);
        break;
      }
      case "setAutonomy": if (typeof m.workerId === "string" && typeof m.mode === "string") void this.handlers.setAutonomy?.(m.workerId, m.mode); break;
      case "refreshPlans": void room.plan?.refresh(undefined, true); break;
      case "hostCheck": void c.hosts?.check(typeof m.name === "string" ? m.name : undefined); break;
      case "copyHook": { const h = this.hooksPayload().hooks.find((x) => x.id === m.id); if (h?.url) this.handlers.copy?.(h.url); break; }
    }
  }

  private post(msg: unknown) {
    this.port.post(msg);
  }
}
