import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { AgentAdapter, TurnRequest, TurnResult, approvalAllowed, approvalReason } from "../src/adapters/types";
import { RateLimitError } from "../src/core/scheduler";
import { ensureWorktree } from "../src/core/worktree";
import type { ProcessLike } from "../src/remote/host";
import { encode } from "../src/remote/protocol";
import { Runner } from "../src/remote/runner";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * What the "remote CLI" does, selected by markers in the prompt, so tests can drive every path of
 * the runner without a real Claude or Codex.
 */
export const scripted: AgentAdapter = {
  async runTurn(req: TurnRequest): Promise<TurnResult> {
    const p = req.prompt;
    if (p.includes("[ACT]")) { req.onActivity("Edit a.ts"); req.onActivity("Bash npm test"); }
    if (p.includes("[APPROVE]")) {
      const r = await req.approve("Bash", { command: "ls" });
      const why = approvalReason(r);
      return { text: approvalAllowed(r) ? "approved" : `denied${why ? `:${why}` : ""}` };
    }
    if (p.includes("[AUTONOMY]")) {
      return { text: `autonomy:${req.autonomy}` };
    }
    if (p.includes("[MCP]")) {
      // exactly what Claude/Codex do: speak MCP over HTTP to the URL they were given
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
      const client = new Client({ name: "remote-cli", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(req.mcpUrl)));
      const tools = (await client.listTools()).tools.map((t) => t.name);
      await client.callTool({ name: "post_message", arguments: { text: "chào từ máy xa @qa" } });
      const created = await client.callTool({ name: "create_task", arguments: { title: "task từ máy xa", assignee: "be" } });
      await client.close();
      return { text: JSON.stringify({ tools: tools.length, created: (created.content as { text: string }[])[0].text.length > 0 }) };
    }
    if (p.includes("[BADMCP]")) {
      const u = new URL(req.mcpUrl);
      const r = await fetch(`${u.origin}/deadbeefdeadbeef`, { method: "POST", body: "{}" });
      return { text: String(r.status) };
    }
    if (p.includes("[FAIL]")) throw new Error("boom");
    if (p.includes("[RATE]")) throw new RateLimitError("429 từ xa", 1234);
    if (p.includes("[SLEEP]")) {
      await new Promise<void>((_, reject) => req.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }
    if (p.includes("[SLOW]")) await sleep(300);
    if (p.includes("[ECHO]")) {
      return {
        sessionId: "sess-" + req.worker.id,
        text: JSON.stringify({
          cwd: req.cwd, session: req.sessionId, readOnly: req.readOnly, worker: req.worker.id, tools: req.worker.allowedTools, sandbox: req.worker.sandbox,
          // no raw @mentions: the reply is posted to the room and would wake those workers
          sys: req.systemAppend.replace(/@/g, "＠"), claudeSkills: req.claudeSkills, extra: req.extraReadDirs, account: req.account.id, home: req.account.home, apiKeyEnv: req.account.apiKeyEnv,
        }),
      };
    }
    return {
      sessionId: "sess-" + req.worker.id, text: "ok:" + p.slice(0, 24),
      usage: { model: "fake-1", input: 10, output: 5, cacheRead: 20, cacheWrite: 0, costUsd: 0.01, estimated: false, numTurns: 1 },
    };
  },
};

/** A runner living in this process, wired to the hub through two pipes instead of ssh. */
export function inProcess(home: string, adapter: AgentAdapter = scripted, extra: { noise?: boolean; deaf?: boolean } = {}) {
  const runners: Runner[] = [];
  const spawn = (): ProcessLike => {
    const toRunner = new PassThrough(), fromRunner = new PassThrough(), err = new PassThrough();
    const ev = new EventEmitter();
    if (extra.noise) fromRunner.write("Welcome to the box\nmotd: patches pending\n");
    const info = { node: "22.0.0", platform: "linux", arch: "x64", hostname: "box", home, claude: "/usr/bin/claude" };
    if (extra.deaf) {
      // says ready, then never answers anything (a half-dead ssh link)
      fromRunner.write(encode({ t: "ready", v: 1, ...info }));
    } else {
      const r = new Runner(toRunner, fromRunner, { home, ensureWorktree, makeAdapter: () => adapter, info });
      runners.push(r);
      void r.run();
    }
    return {
      stdin: toRunner, stdout: fromRunner, stderr: err,
      kill: () => { toRunner.end(); fromRunner.end(); ev.emit("exit", 143); },
      on: ((e: string, cb: (...a: any[]) => void) => ev.on(e, cb)) as ProcessLike["on"],
    };
  };
  return { spawn, runners };
}
