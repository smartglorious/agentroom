import { test } from "node:test";
import assert from "node:assert/strict";
import "../media/view.js";

type Any = any; // eslint-disable-line
const V = (globalThis as Any).ARView;

test("view: parses the Markdown agents write", () => {
  const b = V.parse("## Xong\n\nDòng 1\ndòng 2\n\n- a\n  - b\n- [x] c\n  tiếp\n1. d\n\n```ts\nconst a = `x`;\n- không phải list\n```\n| A | B |\n|---|:-:|\n| 1 | 2 |\n\n> trích\n---");
  assert.deepEqual(b.map((x: Any) => x.t), ["h", "p", "list", "code", "table", "quote", "hr"]);
  assert.equal(b[1].v, "Dòng 1\ndòng 2", "line breaks are kept, as in a chat");
  assert.deepEqual(b[2].items.map((i: Any) => [i.depth, i.mark, i.v]), [[0, "•", "a"], [1, "•", "b"], [0, "☑", "c\ntiếp"], [0, "1.", "d"]]);
  assert.equal(b[3].v, "const a = `x`;\n- không phải list");
  assert.deepEqual(b[4].rows, [["1", "2"]]);
});

test("view: an unclosed fence and odd input do not lose text", () => {
  assert.deepEqual(V.parse("```\nabc"), [{ t: "code", lang: "", v: "abc" }]);
  assert.deepEqual(V.parse("a | b"), [{ t: "p", v: "a | b" }]);
  assert.deepEqual(V.parse(""), []);
});

test("view: inline marks, links only to http(s), snake_case untouched", () => {
  assert.deepEqual(V.inline("**@be** xem `a*b*` my_file_name"), [{ t: "b", c: [{ t: "mention", v: "@be" }] }, { t: "text", v: " xem " }, { t: "code", v: "a*b*" }, { t: "text", v: " my_file_name" }]);
  assert.equal(V.inline("[x](https://a.b/c)")[0].href, "https://a.b/c");
  assert.equal(V.inline("xem https://a.b/c.")[1].href, "https://a.b/c");
  assert.ok(V.inline("[x](javascript:alert(1)) [y](command:foo)").every((t: Any) => t.t === "text"));
  assert.equal(V.inline("2 * 3 * 4").map((t: Any) => t.t).join(), "text");
});

test("view: plain text keeps every character and only marks addresses and mentions", () => {
  const t = "@lan xem **này**: https://github.com/a/b/pull/1. (http://x.y/z) javascript:alert(1)";
  assert.equal(V.marks(t).map((x: Any) => x.v).join(""), t);
  assert.deepEqual(V.marks(t).filter((x: Any) => x.t !== "text"), [{ t: "mention", v: "@lan" }, { t: "link", v: "https://github.com/a/b/pull/1", href: "https://github.com/a/b/pull/1" }, { t: "link", v: "http://x.y/z", href: "http://x.y/z" }]);
});

test("view: hostile text is parsed in reasonable time", () => {
  const start = Date.now();
  for (const c of ["`", "*", "**a", "[", "[a](", "@", "https://", "|-", "> ", "- ", " ", "- - ", "_ "]) { const t = c.repeat(20_000); V.parse(t); V.inline(t); V.marks(t); }
  assert.ok(Date.now() - start < 4000, `${Date.now() - start} ms`);
});

test("view: an approval shows every field, marks a cut and exposes hidden characters", () => {
  assert.deepEqual(V.approvalParts({ timeout: 5, command: "ls\nrm x", dangerouslyDisableSandbox: true }), [
    { kind: "code", v: "ls\nrm x" }, { kind: "field", key: "timeout", v: "5" }, { kind: "field", key: "dangerouslyDisableSandbox", v: "true" }]);
  assert.deepEqual(V.approvalParts({ new_string: "b", old_string: "a", file_path: "x.ts" }).map((p: Any) => p.kind), ["path", "del", "add"]);
  assert.equal(V.approvalParts({ command: "echo \u202Etxt\u200B\u001b[2K" })[0].v, "echo \\u202etxt\\u200b\\u001b[2K");
  assert.deepEqual(V.approvalParts({ command: ["a", "b"] })[0], { kind: "field", key: "command", v: '[\n  "a",\n  "b"\n]' });
  assert.equal(V.approvalParts({ content: "x".repeat(9000) })[0].cut, 1000);
  assert.deepEqual(V.approvalParts("raw"), [{ kind: "code", v: "raw" }]);
  assert.equal(V.approvalParts({ constructor: "c" })[0].kind, "field");
});

test("view: @ suggestions", () => {
  const W = [{ id: "lead", name: "Lan" }, { id: "be", name: "Minh" }, { id: "ha", name: "Hà Đỗ" }];
  assert.deepEqual(V.mentionAt("hỏi @mi", 7), { start: 4, query: "mi" });
  assert.equal(V.mentionAt("a@b.c", 5), null, "an address is not a mention");
  assert.deepEqual(V.matchWorkers(W, "do").map((w: Any) => w.id), ["ha"]);
  assert.deepEqual(V.matchWorkers(W, "a").map((w: Any) => w.id), ["lead", "ha"]);
  assert.equal(V.matchWorkers(W, "").length, 3);
});
