/* eslint-disable @typescript-eslint/no-explicit-any */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Starts the real extension.ts against a stand-in for the `vscode` module: it shows that the pieces are wired together,
// not how VS Code itself behaves.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => unknown, what: string, ms = 10_000) => { for (const t = Date.now(); !ok(); await sleep(10)) if (Date.now() - t > ms) throw new Error("timed out: " + what); };

function fakeVscode(ws: string, settings: Record<string, unknown>) {
  const commands = new Map<string, (...a: any[]) => any>(), shown: string[] = [], out: string[] = [], state = new Map<string, unknown>();
  let provider: any, answer: string | undefined;
  const off = { dispose() {} };
  const uri = (p: string) => ({ fsPath: p, path: p, toString: () => p });
  const say = async (text: string) => { shown.push(text); return answer; };
  const api = {
    Uri: { file: uri, parse: uri, joinPath: (b: any, ...p: string[]) => uri(join(b.fsPath, ...p)) },
    ConfigurationTarget: { Global: 1, Workspace: 2 }, ProgressLocation: { Notification: 1 }, StatusBarAlignment: { Left: 1 }, env: { language: "vi", clipboard: { writeText() {} } },
    window: {
      registerWebviewViewProvider: (_: string, p: unknown) => { provider = p; return off; }, createOutputChannel: () => ({ appendLine: (t: string) => out.push(t), dispose() {}, show() {} }),
      showWarningMessage: say, showInformationMessage: say, showErrorMessage: say, showTextDocument: async () => undefined, showQuickPick: async () => undefined, showInputBox: async () => undefined,
    },
    workspace: {
      workspaceFolders: [{ uri: uri(ws) }], registerTextDocumentContentProvider: () => off, onDidChangeConfiguration: () => off, onDidChangeWorkspaceFolders: () => off, openTextDocument: async () => ({}),
      createFileSystemWatcher: () => ({ onDidChange: () => off, onDidCreate: () => off, onDidDelete: () => off, dispose() {} }), onDidSaveTextDocument: () => off,
      getConfiguration: (s = "") => ({ get: (k: string, d?: unknown) => settings[`${s}.${k}`] ?? d, inspect: () => undefined, update: async () => undefined }),
    },
    commands: { registerCommand: (n: string, f: any) => { commands.set(n, f); return off; }, executeCommand: async (n: string, ...a: unknown[]) => commands.get(n)?.(...a) },
  };
  const ctx = {
    subscriptions: [] as { dispose(): void }[], extensionUri: uri("/ext"), extensionPath: join(__dirname, ".."), globalStorageUri: uri(mkdtempSync(join(tmpdir(), "vsg-"))), extension: { packageJSON: JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) },
    globalState: { get: (k: string, d?: unknown) => state.get(k) ?? d, update: async (k: string, v: unknown) => void state.set(k, v) }, secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined },
  };
  const openView = () => {
    const got: any[] = []; let onMsg!: (m: unknown) => void;
    const webview = { options: {}, html: "", cspSource: "vscode-resource:", asWebviewUri: (u: any) => u, postMessage: async (m: unknown) => { got.push(m); return true; }, onDidReceiveMessage: (f: any) => { onMsg = f; return off; } };
    provider.resolveWebviewView({ webview, onDidDispose: () => off, onDidChangeVisibility: () => off });
    return { got, webview, send: (m: unknown) => onMsg(m) };
  };
  return { api, ctx, commands, shown, out, state, openView, answerWith: (a?: string) => { answer = a; } };
}

for (const localApi of [true, false]) test(`extension: opens a project, shows the room, takes messages and mode changes, and lets go of the folder (local API ${localApi ? "on" : "off"})`, { timeout: 60_000 }, async () => {
  const ws = mkdtempSync(join(tmpdir(), "vsw-")), lock = join(ws, ".agentroom", "state", "room.lock");
  mkdirSync(join(ws, ".agentroom"));
  writeFileSync(join(ws, ".agentroom", "workers.yaml"), "accounts: { c: { provider: claude } }\nworkers:\n  - { id: lead, name: Lan, role: Lead, account: c, coordinator: true }\n  - { id: be, name: Minh, role: Backend, account: c }\n");
  // node stands in for the Claude CLI: it refuses the arguments, so a turn fails at once. A path that does not exist would not do,
  // because the extension then looks for a real CLI on this machine.
  const v = fakeVscode(ws, { "agentroom.localApi.enabled": localApi, "agentroom.claudePath": process.execPath, "agentroom.planUsage.pollMinutes": 0, "agentroom.language": "vi" });
  const load = (Module as any)._load;
  (Module as any)._load = function (id: string, ...rest: unknown[]) { return id === "vscode" ? api() : load.call(this, id, ...rest); };
  const api = () => (globalThis as any).__vscode;
  (globalThis as any).__vscode = v.api;
  let ext: { activate(c: unknown): Promise<void>; deactivate(): void } | undefined;
  try {
    // A fresh copy of the extension: it binds to `vscode` when it is loaded.
    const file = join(__dirname, "extension-under-test.js");
    delete require.cache[require.resolve(file)];
    ext = require(file) as NonNullable<typeof ext>;
    await ext.activate(v.ctx);
    const page = v.openView();
    assert.match(page.webview.html, /style-src vscode-resource:; script-src 'nonce-/);
    page.send({ type: "ready" });
    await until(() => page.got.some((m) => m.type === "init" && m.state), "the room's state");
    assert.deepEqual(page.got.find((m) => m.state).state.workers.map((w: any) => w.id), ["lead", "be"]);
    assert.equal(v.out.some((l) => l.startsWith("[api] http://127.0.0.1:")), localApi);
    assert.ok(existsSync(lock));

    page.send({ type: "send", text: "@be chào" });
    await until(() => page.got.some((m) => m.type === "message" && m.msg.from === "user"), "my message comes back");
    await until(() => page.got.some((m) => m.type === "status" && m.status.id === "be" && m.status.state === "error"), "the turn failed and says so");

    page.send({ type: "setAutonomy", workerId: "be", mode: "auto" });
    await until(() => [...v.state.values()].includes("auto"), "Auto is remembered on this machine");
    page.send({ type: "setAutonomy", workerId: "be", mode: "full" });
    await until(() => v.shown.some((t) => /FULL ACCESS/.test(t)), "Full is confirmed first");
    await sleep(50);
    const mode = () => page.got.filter((m) => m.type === "workers").at(-1).workers.find((w: any) => w.id === "be").autonomy;
    assert.equal(mode(), "auto", "declined: nothing changed");
    v.answerWith("Bật Full Access");
    page.send({ type: "setAutonomy", workerId: "be", mode: "full" });
    await until(() => mode() === "full", "accepted");
    assert.ok(![...v.state.values()].includes("full"), "Full is never written down");

    page.send({ type: "getSettings" });
    await until(() => page.got.some((m) => m.type === "settings"), "settings");
    ext.deactivate();
    assert.ok(!existsSync(lock), "the folder is free for another window");
  } finally { ext?.deactivate(); for (const d of v.ctx.subscriptions) d.dispose(); (Module as any)._load = load; }
});
