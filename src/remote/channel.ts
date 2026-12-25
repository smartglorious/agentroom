import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * Lines between a runner and its hub over a connection that may break and come back.
 *
 * Every line has a number and is kept until the other side confirms it. After a reconnect each side says the last number it
 * received and gets the rest, so a turn that is running does not notice a short outage: no line is lost, repeated or reordered.
 * An outage longer than `graceMs` ends the channel, and then the turn fails exactly as it does when ssh closes.
 */
export type Frame =
  /** Runner → hub, first frame of every connection. `boot` names the runner process, `session` this channel; `fresh`: it was never welcomed yet. */
  | { k: "hello"; token: string; boot: string; session: string; fresh: boolean; lastSeq: number }
  /** Hub → runner. `resumed` false: the hub has no such session, so what the runner had running is lost. */
  | { k: "welcome"; lastSeq: number; resumed: boolean }
  | { k: "data"; seq: number; line: string }
  | { k: "ack"; seq: number };

/** What the channel needs from a connection. */
export interface FrameSocket {
  send(text: string): void;
  close(): void;
}

export const GRACE_MS = 60_000;
export const MAX_UNACKED_BYTES = 16_000_000;
const ACK_DELAY_MS = 20;

const isSeq = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/** Reads one frame, or undefined when it is not one: the other side may be hostile. */
export function parseFrame(text: string): Frame | undefined {
  let f: Record<string, unknown>;
  try { f = JSON.parse(text) as Record<string, unknown>; } catch { return undefined; }
  if (!f || typeof f !== "object") return undefined;
  const id = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 200;
  switch (f.k) {
    case "hello": return id(f.token) && id(f.boot) && id(f.session) && typeof f.fresh === "boolean" && isSeq(f.lastSeq) ? (f as unknown as Frame) : undefined;
    case "welcome": return isSeq(f.lastSeq) && typeof f.resumed === "boolean" ? (f as unknown as Frame) : undefined;
    case "data": return isSeq(f.seq) && typeof f.line === "string" ? (f as unknown as Frame) : undefined;
    case "ack": return isSeq(f.seq) ? (f as unknown as Frame) : undefined;
    default: return undefined;
  }
}

export interface ChannelOptions { graceMs?: number; maxUnackedBytes?: number }

export class ResumableChannel extends EventEmitter<{ line: [string]; expired: [string] }> {
  private socket?: FrameSocket;
  private unacked: { seq: number; line: string; bytes: number }[] = [];
  private unackedBytes = 0;
  private nextSeq = 1;
  private received = 0;
  private confirmed = 0;
  private ackTimer?: NodeJS.Timeout;
  private graceTimer?: NodeJS.Timeout;
  private ended = false;

  constructor(private o: ChannelOptions = {}) { super(); }

  /** Number of the last line received: what the other side must not send again. */
  get lastSeq() { return this.received; }
  get connected() { return !!this.socket; }
  get expired() { return this.ended; }

  send(line: string) {
    if (this.ended) return;
    const m = { seq: this.nextSeq++, line, bytes: Buffer.byteLength(line) };
    this.unacked.push(m);
    this.unackedBytes += m.bytes;
    if (this.unackedBytes > (this.o.maxUnackedBytes ?? MAX_UNACKED_BYTES)) return this.expire("too much unconfirmed data");
    this.write(m);
  }

  /** A connection whose handshake is done. It replaces the one before; `peerLastSeq` is what the other side already has. */
  attach(socket: FrameSocket, peerLastSeq: number) {
    if (this.ended) return socket.close();
    // Outside this range the two sides do not share a history, and reconnecting again would never fix it.
    if (peerLastSeq >= this.nextSeq || peerLastSeq < this.confirmed) { socket.close(); return this.expire("the two sides disagree about what was received"); }
    const old = this.socket;
    this.socket = socket;
    old?.close();
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
    this.confirm(peerLastSeq);
    for (const m of this.unacked) this.write(m);
  }

  /** The connection is gone (not one that was already replaced): wait for the next one, but not for ever. */
  detach(socket: FrameSocket) {
    if (this.ended || this.socket !== socket) return;
    this.socket = undefined;
    clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
    this.graceTimer = setTimeout(() => this.expire("the connection did not come back in time"), this.o.graceMs ?? GRACE_MS);
  }

  /** A frame from `socket`. Anything unexpected closes that connection; the reconnect sorts it out. */
  receive(socket: FrameSocket, f: Frame | undefined) {
    if (this.ended || this.socket !== socket) return;
    if (f?.k === "ack" && f.seq < this.nextSeq) return this.confirm(f.seq);
    if (f?.k === "data") {
      if (f.seq > this.received + 1) return this.drop(socket);
      this.ackSoon();
      if (f.seq <= this.received) return;
      this.received = f.seq;
      this.emit("line", f.line);
      return;
    }
    this.drop(socket);
  }

  /** Ends the channel for good. Lines not yet confirmed are lost. */
  expire(reason: string) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.graceTimer);
    clearTimeout(this.ackTimer);
    const s = this.socket;
    this.socket = undefined;
    this.unacked = [];
    this.unackedBytes = 0;
    s?.close();
    this.emit("expired", reason);
  }

  private drop(socket: FrameSocket) { this.detach(socket); socket.close(); }

  private confirm(seq: number) {
    this.confirmed = Math.max(this.confirmed, seq);
    let n = 0;
    while (n < this.unacked.length && this.unacked[n].seq <= seq) this.unackedBytes -= this.unacked[n++].bytes;
    if (n) this.unacked.splice(0, n);
  }

  private write(m: { seq: number; line: string }) { this.socket?.send(JSON.stringify({ k: "data", seq: m.seq, line: m.line } satisfies Frame)); }

  private ackSoon() {
    this.ackTimer ??= setTimeout(() => {
      this.ackTimer = undefined;
      this.socket?.send(JSON.stringify({ k: "ack", seq: this.received } satisfies Frame));
    }, ACK_DELAY_MS);
  }
}

/** The channel as the byte streams the runner and the hub already speak over ssh. `input` ends when the channel does. */
export function channelStreams(channel: ResumableChannel): { input: Readable; output: Writable } {
  const input = new Readable({ read() { /* pushed as lines arrive */ } });
  channel.on("line", (l) => { input.push(l + "\n"); });
  channel.once("expired", () => { input.push(null); });
  let rest = "";
  const utf8 = new StringDecoder("utf8");
  const output = new Writable({
    decodeStrings: false,
    write(chunk: Buffer | string, _enc, done) {
      rest += typeof chunk === "string" ? chunk : utf8.write(chunk);
      let i: number;
      while ((i = rest.indexOf("\n")) >= 0) { channel.send(rest.slice(0, i)); rest = rest.slice(i + 1); }
      done();
    },
  });
  return { input, output };
}
