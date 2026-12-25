import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { WebSocket } from "ws";
import { ChannelOptions, type Frame, type FrameSocket, ResumableChannel, channelStreams, parseFrame } from "./channel";

const REJECTED = 4401;

export interface SocketRunnerOptions extends ChannelOptions {
  url: string;
  token: string;
  /** Builds a runner for one session; it ends when its input does. */
  makeRunner(input: Readable, output: Writable): { run(): Promise<void> };
  /** First wait between attempts; doubles up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
  /** Close a connection on which nothing (not even a probe of the hub) arrived for this long. */
  silentMs?: number;
  log?: (text: string) => void;
  signal?: AbortSignal;
}

export class RunnerRejectedError extends Error {}

/** The token travels in the first frame, so it must not cross a network in the clear. */
export function checkHubUrl(raw: string, allowPlain = false): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`AR_HUB_URL không hợp lệ: ${raw}`); }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "wss:" && !(u.protocol === "ws:" && (local || allowPlain))) throw new Error("AR_HUB_URL phải là wss:// (ws:// chỉ dùng cho máy này, hoặc khi đặt AR_HUB_ALLOW_PLAIN=1 trong mạng riêng)");
  return raw;
}

/**
 * Keeps a runner connected to its hub until `signal` aborts or the hub refuses the token. An outage within the grace period
 * changes nothing for the turns that run; after it they are stopped and a new session starts.
 */
export async function runOverSocket(o: SocketRunnerOptions): Promise<void> {
  const boot = randomUUID();
  while (!o.signal?.aborted) {
    const channel = new ResumableChannel(o);
    const streams = channelStreams(channel);
    const done = o.makeRunner(streams.input, streams.output).run();
    // A failure to start must end the session, not leave it waiting for ever.
    done.catch((e) => channel.expire(String(e)));
    let refused = false;
    try { refused = !(await keepConnected(o, boot, channel)); } finally { channel.expire("stopped"); }
    await done;
    if (refused) throw new RunnerRejectedError("Hub từ chối token của runner (đã bị thu hồi, hoặc một tiến trình khác đang dùng).");
  }
}

/** Connects and reconnects for one session. Resolves when the session is over; false = the hub refused the token. */
async function keepConnected(o: SocketRunnerOptions, boot: string, channel: ResumableChannel): Promise<boolean> {
  const session = randomUUID();
  const first = o.retryMs ?? 500;
  let wait = first;
  while (!channel.expired && !o.signal?.aborted) {
    const code = await connectOnce(o, boot, session, channel, () => { wait = first; });
    if (code === REJECTED) return false;
    if (channel.expired || o.signal?.aborted) break;
    // Some jitter, so many runners do not come back at the same instant after the hub restarts.
    await pause(wait * (0.75 + Math.random() / 2), channel, o.signal);
    wait = Math.min(wait * 2, o.maxRetryMs ?? 5_000);
  }
  return true;
}

function connectOnce(o: SocketRunnerOptions, boot: string, session: string, channel: ResumableChannel, onWelcome: () => void): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(o.url, { handshakeTimeout: 10_000, maxPayload: 20_000_000 });
    const socket: FrameSocket = { send: (t) => { if (ws.readyState === ws.OPEN) ws.send(t); }, close: () => ws.close(1000) };
    let welcomed = false;
    let seen = Date.now();
    const silent = o.silentMs ?? 45_000;
    const watch = setInterval(() => { if (Date.now() - seen > silent) ws.terminate(); }, Math.min(silent / 3, 5_000));
    const stop = () => ws.terminate();
    o.signal?.addEventListener("abort", stop, { once: true });
    channel.once("expired", stop);
    ws.on("open", () => ws.send(JSON.stringify({ k: "hello", token: o.token, boot, session, fresh: !attached.has(channel), lastSeq: channel.lastSeq } satisfies Frame)));
    ws.on("ping", () => { seen = Date.now(); });
    ws.on("message", (data) => {
      seen = Date.now();
      const f = parseFrame(data.toString());
      if (welcomed) return channel.receive(socket, f);
      if (f?.k !== "welcome") return ws.terminate();
      // The hub lost what it knew of this session (it restarted, or gave up on us): nothing that runs here can be delivered.
      if (!f.resumed && attached.has(channel)) return channel.expire("the hub does not know this session any more");
      welcomed = true;
      attached.add(channel);
      onWelcome();
      channel.attach(socket, f.lastSeq);
    });
    ws.on("error", (e) => o.log?.(`hub: ${e.message}`));
    ws.on("close", (code) => {
      clearInterval(watch);
      o.signal?.removeEventListener("abort", stop);
      channel.off("expired", stop);
      channel.detach(socket);
      resolve(code);
    });
  });
}

const attached = new WeakSet<ResumableChannel>();

function pause(ms: number, channel: ResumableChannel, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = () => { clearTimeout(t); channel.off("expired", end); signal?.removeEventListener("abort", end); resolve(); };
    const t = setTimeout(end, ms);
    channel.once("expired", end);
    signal?.addEventListener("abort", end, { once: true });
  });
}
