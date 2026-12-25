import { test } from "node:test";
import assert from "node:assert/strict";
import { type Frame, type FrameSocket, ResumableChannel, channelStreams, parseFrame } from "../src/remote/channel";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Two channels and a wire between them that can be cut; frames arrive later, like on a network. */
function pair(o: { graceMs?: number; maxUnackedBytes?: number } = {}) {
  const a = new ResumableChannel(o), b = new ResumableChannel(o);
  const got = { a: [] as string[], b: [] as string[] };
  a.on("line", (l) => got.a.push(l)); b.on("line", (l) => got.b.push(l));
  const connect = () => {
    let up = true;
    const cut = () => { if (!up) return; up = false; a.detach(sa); b.detach(sb); };
    const wire = (to: () => void) => { if (up) setImmediate(() => { if (up) to(); }); };
    const sa: FrameSocket = { send: (t) => wire(() => b.receive(sb, parseFrame(t))), close: cut };
    const sb: FrameSocket = { send: (t) => wire(() => a.receive(sa, parseFrame(t))), close: cut };
    const la = a.lastSeq, lb = b.lastSeq;
    a.attach(sa, lb); b.attach(sb, la);
    return { cut, sa, sb };
  };
  return { a, b, got, connect };
}
const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `line ${from + i}`);

test("channel: a cut in the middle loses, repeats and reorders nothing, in both directions", async () => {
  const { a, b, got, connect } = pair();
  let wire = connect();
  for (const l of lines(0, 40)) { a.send(l); b.send(l); }
  await new Promise((r) => setImmediate(r));
  for (const l of lines(40, 70)) { a.send(l); b.send(l); }
  wire.cut();                                     // these 30 are on the wire or not even sent
  for (const l of lines(70, 100)) { a.send(l); b.send(l); }
  assert.ok(got.b.length < 100, "the cut really happened before everything arrived");
  wire = connect();
  await sleep(60);
  assert.deepEqual(got.b, lines(0, 100));
  assert.deepEqual(got.a, lines(0, 100));
  wire.cut(); wire = connect(); await sleep(40);
  assert.equal(got.b.length, 100, "a further reconnect repeats nothing");
  a.expire("end"); b.expire("end");
});

test("channel: an outage longer than the grace period ends it once; a shorter one does not", async () => {
  const { a, b, connect } = pair({ graceMs: 80 });
  const ended: string[] = [];
  a.on("expired", (r) => ended.push(r));
  let wire = connect();
  wire.cut(); await sleep(30); wire = connect(); await sleep(100);
  assert.deepEqual(ended, [], "came back in time");
  wire.cut(); await sleep(150);
  assert.equal(ended.length, 1);
  a.send("late"); a.expire("again");
  assert.equal(ended.length, 1);
  assert.equal(b.expired, true);
});

test("channel: a side that never connected waits as long as it takes", async () => {
  const { a, got, connect } = pair({ graceMs: 20 });
  a.send("first"); await sleep(60);
  assert.equal(a.expired, false);
  const w = connect(); await sleep(40);
  assert.deepEqual(got.b, ["first"]);
  a.expire("end"); w.cut();
});

test("channel: unconfirmed data has a limit, and confirmed data does not count", async () => {
  const { a, b, got, connect } = pair({ maxUnackedBytes: 1000 });
  connect();
  for (let i = 0; i < 20; i++) { a.send("x".repeat(400)); await sleep(25); }
  assert.equal(got.b.length, 20); assert.equal(a.expired, false);
  const c = new ResumableChannel({ maxUnackedBytes: 1000 });
  let why = ""; c.on("expired", (r) => (why = r));
  c.send("x".repeat(600)); assert.equal(why, "");
  c.send("x".repeat(600)); assert.match(why, /too much/);
  a.expire("end"); b.expire("end");
});

test("channel: a new connection replaces the old one, whose late frames and close are ignored", async () => {
  const { a, b, got, connect } = pair();
  const first = connect();
  a.send("one"); await sleep(30);
  connect();
  b.receive(first.sb, { k: "data", seq: 2, line: "forged on the old socket" });
  b.detach(first.sb);
  assert.equal(b.connected, true);
  a.send("two"); await sleep(30);
  assert.deepEqual(got.b, ["one", "two"]);
  a.expire("end"); b.expire("end");
});

test("channel: gaps, impossible confirmations and rubbish close the connection instead of being believed", () => {
  const bad: (Frame | undefined)[] = [{ k: "data", seq: 5, line: "gap" }, { k: "ack", seq: 9 }, { k: "welcome", lastSeq: 0, resumed: true }, undefined];
  for (const f of bad) {
    const c = new ResumableChannel(); let closed = 0; const got: string[] = [];
    c.on("line", (l) => got.push(l));
    const s: FrameSocket = { send() {}, close: () => { closed++; } };
    c.attach(s, 0); c.receive(s, f);
    assert.deepEqual([closed, got.length, c.connected, c.expired], [1, 0, false, false], JSON.stringify(f));
    c.expire("end");
  }
  const c = new ResumableChannel(); c.attach({ send() {}, close() {} }, 7);
  assert.equal(c.expired, true, "claims to have lines that were never sent");
  const d = new ResumableChannel(); const s: FrameSocket = { send() {}, close() {} };
  d.attach(s, 0); d.send("a"); d.receive(s, { k: "ack", seq: 1 }); d.detach(s); d.attach(s, 0);
  assert.equal(d.expired, true, "asks for a line it had confirmed");
  for (const t of ["", "null", "[]", "{", '{"k":"data","seq":-1,"line":"x"}', '{"k":"data","seq":1.5,"line":"x"}', '{"k":"data","seq":1}', '{"k":"hello","token":"","boot":"b","session":"s","fresh":true,"lastSeq":0}', '{"k":"x"}']) assert.equal(parseFrame(t), undefined, t);
});

test("channel streams: bytes split anywhere become whole lines; the reader ends with the channel", async () => {
  const { a, b, connect } = pair();
  connect();
  const sa = channelStreams(a), sb = channelStreams(b);
  const text = "chào\nhai\n";
  const buf = [...Array(Math.ceil(text.length / 3)).keys()].map((i) => text.slice(i * 3, i * 3 + 3));
  let out = ""; sb.input.setEncoding("utf8"); sb.input.on("data", (d) => (out += d));
  const ended = new Promise((r) => sb.input.on("end", r));
  for (const p of buf) sa.output.write(p);
  await sleep(40);
  assert.equal(out, text);
  b.expire("end"); a.expire("end");
  await ended;
});
