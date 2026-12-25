import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { PassThrough } from "node:stream";
import { type WebSocket, WebSocketServer } from "ws";
import { ChannelOptions, type Frame, type FrameSocket, GRACE_MS, ResumableChannel, channelStreams, parseFrame } from "./channel";
import type { ProcessLike, Transport } from "./host";

/** Close codes the runner acts on. */
export const CLOSE = { rejected: 4401, protocol: 4400 } as const;
/** One line can hold a turn with its skills, or an MCP answer of 8 MB in base64. */
const MAX_PAYLOAD = 20_000_000;

export interface HubOptions extends ChannelOptions {
  helloTimeoutMs?: number;
  /** How often a silent connection is probed; two missed answers close it. */
  probeMs?: number;
  /** How long a turn waits for the runner to call (a sandbox may have to wake up first). */
  readyTimeoutMs?: number;
  log?: (text: string) => void;
}

interface Session { id: string; channel: ResumableChannel; proc: SocketProcess }
interface Slot { name: string; tokenHash: string; boot?: string; session?: Session; waiting?: SocketProcess }

/** What HostConnection sees: a "process" whose stdin and stdout are the channel. */
class SocketProcess implements ProcessLike {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  private ev = new EventEmitter();
  private over = false;
  taken = false;
  constructor(private onKill: (p: SocketProcess) => void) {}
  exit(reason: string) {
    if (this.over) return;
    this.over = true;
    if (reason) this.stderr.write(reason);
    // The reason has to be read before the exit is reported.
    setImmediate(() => { this.stdout.end(); this.ev.emit("exit", null); });
  }
  kill() { this.onKill(this); this.exit(""); }
  on(e: "exit" | "error", cb: (...a: never[]) => void) { this.ev.on(e, cb as (...a: unknown[]) => void); return this; }
}

const hash = (t: string) => createHash("sha256").update(t).digest("hex");

/**
 * Accepts runners that call in over WebSocket, so the machine they run on needs no open port.
 *
 * `issue(name)` gives the token for one start of one host. The first runner process that uses it owns it: a second process with
 * the same token (a worker that read it from the environment, for example) is refused.
 */
export class RunnerHub {
  private slots = new Map<string, Slot>();
  private byToken = new Map<string, Slot>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

  constructor(private o: HubOptions = {}) {}

  /** A new token for this host. The previous one stops working and its runner is disconnected. */
  issue(name: string): string {
    this.revoke(name);
    const token = randomBytes(32).toString("base64url");
    const slot = this.slot(name);
    slot.tokenHash = hash(token);
    this.byToken.set(slot.tokenHash, slot);
    return token;
  }

  revoke(name: string) {
    const s = this.slots.get(name);
    if (!s) return;
    this.byToken.delete(s.tokenHash);
    s.tokenHash = "";
    s.boot = undefined;
    s.session?.channel.expire("the token was revoked");
  }

  connected(name: string) { return this.slots.get(name)?.session?.channel.connected ?? false; }

  /** For `HostManager({ spawnerFor: (spec) => hub.transport(spec.name) })`. */
  transport(name: string): Transport {
    return {
      via: "socket",
      spawn: () => {
        const slot = this.slot(name);
        const s = slot.session;
        // The runner may have called before anyone needed it; it said "ready" then, and the stream still holds that line.
        if (s && !s.proc.taken) { s.proc.taken = true; return s.proc; }
        // Someone already used this session and gave up on it: the runner has to start a clean one.
        s?.channel.expire("the hub started over");
        const p = new SocketProcess((x) => { if (slot.waiting === x) slot.waiting = undefined; if (slot.session?.proc === x) slot.session.channel.expire("closed by the hub"); });
        p.taken = true;
        slot.waiting = p;
        return p;
      },
      // The channel decides when an outage is too long; the heartbeat must not be faster than it.
      timeouts: { deadMs: (this.o.graceMs ?? GRACE_MS) + 60_000, ...(this.o.readyTimeoutMs ? { readyTimeoutMs: this.o.readyTimeoutMs } : {}) },
    };
  }

  /** Serves runners at `path` of an HTTP server; other upgrade requests are left alone. */
  attach(server: Server, path = "/runner") {
    server.on("upgrade", (req, socket, head) => {
      if ((req.url ?? "").split("?")[0] === path) this.upgrade(req, socket, head);
    });
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    // Browsers send Origin and runners do not: no web page may pose as one.
    if (req.headers.origin) { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
  }

  close() {
    for (const s of this.slots.values()) { s.session?.channel.expire("the hub closed"); s.waiting?.exit("the hub closed"); }
    this.slots.clear();
    this.byToken.clear();
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
  }

  private slot(name: string): Slot {
    let s = this.slots.get(name);
    if (!s) this.slots.set(name, (s = { name, tokenHash: "" }));
    return s;
  }

  private accept(ws: WebSocket) {
    const socket: FrameSocket = { send: (t) => { if (ws.readyState === ws.OPEN) ws.send(t); }, close: () => ws.close(1000) };
    let channel: ResumableChannel | undefined;
    let alive = true;
    const hello = setTimeout(() => ws.close(CLOSE.protocol), this.o.helloTimeoutMs ?? 10_000);
    const probe = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping(); }, this.o.probeMs ?? 15_000);
    ws.on("pong", () => { alive = true; });
    ws.on("error", () => undefined);
    ws.on("close", () => { clearTimeout(hello); clearInterval(probe); channel?.detach(socket); });
    ws.on("message", (data) => {
      alive = true;
      const f = parseFrame(data.toString());
      if (channel) return channel.receive(socket, f);
      clearTimeout(hello);
      if (f?.k !== "hello") return ws.close(CLOSE.protocol);
      channel = this.welcome(ws, socket, f);
    });
  }

  private welcome(ws: WebSocket, socket: FrameSocket, f: Extract<Frame, { k: "hello" }>): ResumableChannel | undefined {
    const slot = this.byToken.get(hash(f.token));
    if (!slot || (slot.boot !== undefined && slot.boot !== f.boot)) {
      if (slot) this.o.log?.(`[${slot.name}] a second process tried to use the runner's token; refused`);
      ws.close(CLOSE.rejected);
      return undefined;
    }
    slot.boot = f.boot;
    const old = slot.session;
    const resumed = old?.id === f.session && !old.channel.expired;
    if (!resumed && !f.fresh) {
      // It is still in a session we gave up on. Say so; it stops what it runs and comes back with a new one.
      ws.send(JSON.stringify({ k: "welcome", lastSeq: 0, resumed: false } satisfies Frame));
      ws.close(1000);
      return undefined;
    }
    if (!resumed) {
      old?.channel.expire("the runner started over");
      const proc = slot.waiting ?? new SocketProcess((x) => { if (slot.session?.proc === x) slot.session.channel.expire("closed by the hub"); });
      slot.waiting = undefined;
      const channel = new ResumableChannel(this.o);
      const s = channelStreams(channel);
      s.input.pipe(proc.stdout, { end: false });
      proc.stdin.pipe(s.output);
      const session: Session = { id: f.session, channel, proc };
      slot.session = session;
      channel.once("expired", (why) => { if (slot.session === session) slot.session = undefined; proc.exit(why); });
    }
    const { channel } = slot.session!;
    ws.send(JSON.stringify({ k: "welcome", lastSeq: channel.lastSeq, resumed } satisfies Frame));
    channel.attach(socket, f.lastSeq);
    return channel;
  }
}
