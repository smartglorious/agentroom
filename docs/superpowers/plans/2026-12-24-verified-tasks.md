# Verified tasks Implementation Plan

**Goal:** a task with named checks is done only when they pass; repeated failure moves it to a stronger level, then to the owner.
**Spec:** `docs/superpowers/specs/2026-12-24-verified-tasks-design.md`. Executed inline, test first.

- [x] **1. `src/core/checks.ts`** — `parseChecks(raw): CheckDefs`, `checksFor(all, root)`, `runCheck(name, def, cwd, signal): Promise<CheckResult>`, `nextLevel(worker, level)`. Tests: `test/checks.test.ts`.
- [x] **2. Room** — `createTask({checks})`, `finishTask(me, id, result)`, escalation, owner question, hold/release, `stop` aborts. State in `RoomStateStore.loadTaskChecks/saveTaskChecks` (optional). Tests: `test/verified-tasks.test.ts`.
- [x] **3. MCP + API** — `create_task.checks` only when checks exist; `complete_task` uses `finishTask`; `POST /v1/tasks` accepts `checks`.
- [x] **4. Owner configuration** — VS Code `agentroom.checks` (machine scope), `agentroom-daemon checks list|add|remove`; task card shows checks.
- [x] **5. Codex effort** — level effort reaches Codex as `modelReasoningEffort`, local and remote.
- [x] **6. SDKs** — Claude Agent SDK 0.3.358 (keep `mcpServersDelivery: "argv"` for older CLIs), Codex SDK 0.180.0.
- [x] **7. `bench:room --scenario`-style ladder bench** with a scripted model, docs, changelog.

## Review focus
A check that hangs · a check that spawns children · the worker finishing twice at once · a restart with a question open · the owner removing a check that a task still needs.
