import { tr } from "../core/i18n";
import { plugins as bundledPlugins } from "agentroom:plugins";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter } from "../adapters/claude";
import { CodexAdapter } from "../adapters/codex";
import { makePlanProbe } from "../adapters/plan";
import type { AgentAdapter } from "../adapters/types";
import { BotApi } from "../channels/telegram/api";
import { BotDeps, TelegramBot } from "../channels/telegram/bot";
import { TelegramService } from "../channels/telegram/service";
import { findExecutable } from "../core/cli";
import { parseConfig } from "../core/config";
import { RoomLock } from "../core/lock";
import type { Room } from "../core/room";
import { liveChecks } from "../core/checks";
import { createRoomHost, storageReport } from "../core/host";
import type { HostDef } from "../core/types";
import { fingerprint } from "../remote/host";
import { DaemonStore, defaultStoreFile, pairingFile } from "./store";

export const EXIT = { ok: 0, config: 2, locked: 3 } as const;

export class DaemonError extends Error {
  constructor(readonly exitCode: number, message: string) {
    super(message);
  }
}

export interface DaemonOptions {
  /** The project folder (the one that contains .agentroom/workers.yaml). */
  root: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Seize the room from whoever holds it (a VS Code window, or another daemon). */
  takeOver?: boolean;
  log?: (text: string) => void;
  /** Path of dist/runner.mjs, uploaded to remote hosts. */
  runnerPath?: string;
  // Test seams.
  adapters?: { claude: AgentAdapter; codex: AgentAdapter };
  apiBase?: string;
  bot?: BotDeps;
  planProbe?: import("../core/plan").PlanProbe;
  lockHeartbeatMs?: number;
}

export interface DaemonHandle {
  room: Room;
  telegram?: TelegramService;
  /** Authenticated loopback API used by thin clients. */
  apiUrl: string;
  /** Resolves when another process took the room over; the daemon has already shut down by then. */
  lost: Promise<void>;
  /** New 10-minute pairing code, also written to the pairing file for `agentroom-daemon pair`. */
  requestPairing(): { code: string; expiresAt: number } | undefined;
  stop(): void;
}

/** `trust-hosts` records "<root>|<fingerprint>"; a repo cannot make the daemon ssh anywhere on its own. */
export const hostTrusted = (store: DaemonStore, root: string, spec: HostDef) => store.read().trusted?.includes(`${root}|${fingerprint(spec)}`) ?? false;

const tokenId = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 12);

/**
 * The same room VS Code runs — Telegram, schedules, webhooks, remote hosts — without a window.
 * It takes the same RoomLock, so a daemon and a VS Code window never orchestrate one folder together.
 */
export async function startDaemon(o: DaemonOptions): Promise<DaemonHandle> {
  const log = o.log ?? (() => {});
  const home = o.home ?? homedir();
  const env = o.env ?? process.env;
  const file = join(o.root, ".agentroom", "workers.yaml");
  if (!existsSync(file)) throw new DaemonError(EXIT.config, tr("Không thấy {file}. Chạy với --root <thư mục project>.", { file }));

  let config;
  try {
    config = parseConfig(readFileSync(file, "utf8"));
  } catch (e) {
    throw new DaemonError(EXIT.config, tr("workers.yaml lỗi — {p}", { p: e instanceof Error ? e.message : e }));
  }

  const lock = new RoomLock(join(o.root, ".agentroom", "state", "room.lock"), { kind: "daemon", heartbeatMs: o.lockHeartbeatMs });
  if (o.takeOver) lock.takeOver();
  else {
    const got = lock.acquire();
    if (!got.ok) {
      const h = got.holder;
      throw new DaemonError(EXIT.locked, tr("Phòng đang chạy ở {who}. Dùng --take-over để chiếm quyền.", { who: h ? tr("{kind} (máy {host}, pid {pid})", { kind: h.kind === "daemon" ? tr("một daemon khác") : tr("một cửa sổ VS Code"), host: h.host, pid: h.pid }) : tr("một tiến trình khác") }));
    }
  }

  const store = new DaemonStore(defaultStoreFile(home));
  const settings = () => store.settings();
  const disposers: (() => void)[] = [];
  let stopped = false;
  let onLost!: () => void;
  const lost = new Promise<void>((r) => (onLost = r));

  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const d of disposers.reverse()) { try { d(); } catch { /* shutting down */ } }
    lock.release();
  };
  lock.on("lost", () => { log(tr("Một tiến trình khác đã chiếm quyền điều phối; daemon dừng.")); stop(); onLost(); });

  try {
    const s0 = settings();
    const cli = (name: "claude" | "codex") => () => {
      const found = findExecutable(name, settings()[`${name}Path` as "claudePath" | "codexPath"]);
      if (!found) throw new Error(tr("Không tìm thấy CLI \"{name}\" (PATH của daemon: {p}). Cài nó hoặc chạy: agentroom-daemon set {name}Path /đường/dẫn/{name}", { name, p: env.PATH ?? "" }));
      return found;
    };

    const adapters = o.adapters ?? { claude: new ClaudeAdapter(cli("claude")), codex: new CodexAdapter(cli("codex"), () => settings().pricing) };
    const runnerFile = o.runnerPath && existsSync(o.runnerPath) ? o.runnerPath : undefined;
    if (config.hosts.length && !runnerFile) log(tr("Thiếu dist/runner.mjs nên không chạy được worker trên máy khác."));
    const host = await createRoomHost({
      root: o.root, home, env, config, adapters, log,
      settings: s0,
      prices: () => settings().pricing,
      autonomyStore: {
        get: (id) => store.read().autonomy?.[`${o.root}|${id}`],
        set: (id, m) => store.update((f) => { f.autonomy = { ...f.autonomy, [`${o.root}|${id}`]: m }; }),
      },
      checks: liveChecks(() => store.read().checks, o.root, (msg) => log(tr("Khai báo kiểm tra không hợp lệ: {msg}", { msg }))),
      planProbe: o.planProbe ?? makePlanProbe({ claude: () => findExecutable("claude", settings().claudePath), codex: cli("codex") }),
      planPollMs: () => settings().planPollMinutes * 60_000,
      remote: {
        runner: runnerFile ? readFileSync(runnerFile) : undefined,
        // Nobody is here to click "allow": hosts must have been approved with `trust-hosts`.
        confirm: async (spec) => {
          const ok = hostTrusted(store, o.root, spec);
          if (!ok) log(tr("Host \"{name}\" ({ssh}) chưa được cho phép. Chạy: agentroom-daemon trust-hosts --root {root}", { name: spec.name, ssh: spec.ssh, root: o.root }));
          return ok;
        },
      },
      plugins: bundledPlugins,
      localApi: { tokenFile: join(home, ".agentroom", "local-api.token") },
      onSchedule: (id, workerId) => log(tr("lịch \"{id}\" → {workerId}", { id, workerId })),
    });
    disposers.push(host.dispose);
    const { room, usage } = host;
    const report = storageReport(host.storage);
    if (report) log(report);
    if (host.recovered) log(`Recovered ${host.recovered} durable inbox message(s).`);
    log(`local API: ${host.localApi!.url()}`);
    for (const p of host.problems) log(`skill: ${p}`);
    if (host.hookServer) log(`webhook: http://127.0.0.1:${host.hookServer.port}/hook/<id>`);
    else if (host.hookError) log(tr("không mở được cổng webhook {port} ({p}); đổi bằng: agentroom-daemon set hookPort <cổng>", { port: s0.hookPort, p: host.hookError }));

    // Telegram: on whenever a token is known (AGENTROOM_TELEGRAM_TOKEN wins over the stored one).
    let telegram: TelegramService | undefined;
    const token = env.AGENTROOM_TELEGRAM_TOKEN?.trim() || store.read().telegram?.token;
    if (token) {
      const id = tokenId(token);
      // Only for a self-hosted Bot API server or a test double; the token is sent there.
      const apiBase = o.apiBase ?? env.AGENTROOM_TELEGRAM_API;
      telegram = new TelegramService({
        room, usage, config,
        bot: new TelegramBot(new BotApi(token, apiBase ? { apiBase } : {}), { log: (t) => { log(`[telegram] ${t}`); if (/lỗi|không (gửi|khởi động)|failed|error/i.test(t)) room.noteIssue({ kind: "error", source: "telegram", title: t }); }, ...o.bot }),
        settings,
        stores: {
          paired: {
            get: () => store.read().telegram?.paired?.[id],
            set: (u) => store.update((f) => {
              f.telegram = { ...f.telegram, paired: { ...f.telegram?.paired } };
              if (u) f.telegram.paired![id] = u; else delete f.telegram.paired![id];
            }),
          },
          pin: { get: () => store.read().telegram?.pin },
        },
        log,
        workspaceName: o.root.split(/[\\/]/).pop(),
      });
      disposers.push(() => telegram!.stop());
      void telegram.start().catch((e) => { const m = tr("không khởi động được: {p}", { p: e instanceof Error ? e.message : e }); log(`[telegram] ${m}`); room.noteIssue({ kind: "error", source: "telegram", title: m }); });
    } else {
      log(tr("Telegram chưa thiết lập (chạy: agentroom-daemon setup-telegram)."));
    }

    const pf = token ? pairingFile(home, tokenId(token)) : undefined;
    if (pf) disposers.push(() => { try { unlinkSync(pf); } catch { /* none */ } });
    const requestPairing = () => {
      if (!telegram || !pf) return undefined;
      const c = telegram.createPairingCode();
      mkdirSync(join(pf, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(pf, JSON.stringify(c), { mode: 0o600 });
      log(tr("mã ghép cặp mới tạo (hết hạn sau 10 phút); xem bằng: agentroom-daemon pair"));
      return c;
    };
    if (telegram && !telegram.status().paired) requestPairing();

    log(tr("daemon đang điều phối {root} ({n} worker)", { root: o.root, n: config.workers.length }));
    return { room, telegram, apiUrl: host.localApi!.url(), lost, requestPairing, stop };
  } catch (e) {
    stop();
    throw e;
  }
}
