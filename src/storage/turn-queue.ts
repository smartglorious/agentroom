import { createHash, randomUUID } from "node:crypto";
import type { ChatMessage } from "../core/types";
import { SqliteRunRepository, type RunRecord } from "./run-events";
import type { SqliteConnection } from "./sqlite";
import type { StepRecord } from "./step-events";
import { DurableWorkflowService, type DurableWorkflowOptions } from "./workflow";

export interface DurableTurn {
  runId: string;
  stepId: string;
  taskId: string;
  workerId: string;
  sessionKey: string;
  messages: ChatMessage[];
}

export interface ClaimedTurn extends DurableTurn { step: StepRecord }
export type TurnClaim =
  | { state: "claimed"; turn: ClaimedTurn }
  | { state: "waiting"; turn: DurableTurn }
  | { state: "completed"; turn: DurableTurn };

interface TurnRoute {
  kind: "room-turn-v1";
  turn: Omit<DurableTurn, "runId" | "stepId">;
}

const routeOf = (run: RunRecord): TurnRoute | undefined => {
  const route = run.route as Partial<TurnRoute> | undefined;
  const turn = route?.turn;
  if (route?.kind !== "room-turn-v1" || !turn || typeof turn.workerId !== "string"
    || typeof turn.sessionKey !== "string" || !Array.isArray(turn.messages)) return undefined;
  return route as TurnRoute;
};

const stableId = (prefix: string, key: string, messages: ChatMessage[]) => {
  const digest = createHash("sha256").update(`${key}\0${messages.map((message) => message.id).join("\0")}`).digest("hex").slice(0, 32);
  return `${prefix}-${digest}`;
};

/** Durable boundary between Room's inbox batches and the Run/Step state machine. */
export class DurableTurnQueue {
  private readonly workflow: DurableWorkflowService;
  private readonly runs: SqliteRunRepository;
  private readonly now: () => number;
  /** Renews one running turn of this process each. */
  private readonly held = new Set<() => Promise<void>>();

  constructor(private readonly db: SqliteConnection, readonly workspaceId: string, options: DurableWorkflowOptions = {}) {
    this.workflow = new DurableWorkflowService(db, options);
    this.runs = new SqliteRunRepository(db);
    this.now = options.now ?? Date.now;
  }

  async enqueue(input: { workerId: string; sessionKey: string; taskId?: string; messages: ChatMessage[] }): Promise<DurableTurn> {
    if (!input.workerId.trim() || !input.sessionKey.trim()) throw new Error("Durable turn needs a worker and session key");
    if (!input.messages.length) throw new Error("Durable turn batch is empty");
    const taskId = input.taskId ?? `room-main:${input.workerId}`;
    await this.ensureTask(taskId, input.taskId ? `Room task ${input.taskId}` : `Main session for ${input.workerId}`);
    const runId = stableId("turn", input.sessionKey, input.messages);
    const stepId = `${runId}:model`;
    const turn = { taskId, workerId: input.workerId, sessionKey: input.sessionKey, messages: input.messages };
    await this.workflow.start({
      workspaceId: this.workspaceId, runId, taskId,
      steps: [{ id: stepId, kind: "model", idempotencyKey: `${runId}/model/0` }],
      route: { kind: "room-turn-v1", turn },
    });
    return { runId, stepId, ...turn };
  }

  async claim(turn: DurableTurn, owner: string): Promise<ClaimedTurn | undefined> {
    await this.renewHeld();
    const leased = await this.workflow.claim(this.workspaceId, turn.stepId, owner);
    if (!leased) return undefined;
    return { ...turn, step: await this.workflow.startClaimed(leased) };
  }

  async begin(input: { workerId: string; sessionKey: string; taskId?: string; messages: ChatMessage[] }, owner: string): Promise<TurnClaim> {
    const turn = await this.enqueue(input);
    const run = await this.runs.get(this.workspaceId, turn.runId);
    if (run && ["succeeded", "failed", "cancelled"].includes(run.status)) return { state: "completed", turn };
    const claimed = await this.claim(turn, owner);
    return claimed ? { state: "claimed", turn: claimed } : { state: "waiting", turn };
  }

  /**
   * A turn can take minutes, far longer than a lease. Without renewals another worker's `claim` runs `recover`, which expires the lease
   * (and would let the turn run twice); the finished turn would then fail with "Event version conflict". So the lease is renewed while the
   * turn runs, and `turn.step` follows each renewal because every event moves the step's version. `stop` waits for a renewal in flight.
   */
  keepAlive(turn: ClaimedTurn): () => Promise<void> {
    let active: Promise<void> | undefined;
    let stopped = false;
    const end = () => { stopped = true; clearInterval(timer); this.held.delete(renew); };
    const renew = async () => {
      if (stopped) return;
      active ??= this.workflow.heartbeat(turn.step).then((step) => { turn.step = step; }, end).finally(() => { active = undefined; });
      await active;
    };
    const timer = setInterval(() => { void renew(); }, Math.max(50, Math.floor(this.workflow.leaseDuration / 3)));
    timer.unref?.();
    this.held.add(renew);
    return async () => { const last = active; end(); await last; };
  }

  /** `recover` expires every lapsed lease. Right after this process was frozen (a laptop that slept) those are its own running turns, so they are renewed first. */
  private async renewHeld(): Promise<void> { await Promise.all([...this.held].map((renew) => renew())); }

  async succeed(turn: ClaimedTurn): Promise<RunRecord> { return await this.workflow.succeed(turn.step); }

  async fail(turn: ClaimedTurn, error: unknown): Promise<RunRecord> { return await this.workflow.fail(turn.step, error); }

  async recoverable(): Promise<DurableTurn[]> {
    await this.renewHeld();
    await this.workflow.recover(this.workspaceId);
    const result: DurableTurn[] = [];
    for (const run of await this.runs.active(this.workspaceId)) {
      const route = routeOf(run);
      if (!route || run.status !== "running") continue;
      const stepId = `${run.id}:model`;
      const step = await this.db.get<{ status: string; retry_at: number | null }>(
        "SELECT status, retry_at FROM steps WHERE workspace_id = ? AND id = ?", [this.workspaceId, stepId],
      );
      if (step?.status === "pending" && (step.retry_at === null || step.retry_at <= this.now())) {
        result.push({ runId: run.id, stepId, ...route.turn });
      }
    }
    return result;
  }

  async nextRecoveryAt(): Promise<number | undefined> {
    const row = await this.db.get<{ at: number | null }>(
      `SELECT MIN(steps.lease_expires_at) AS at FROM steps
       JOIN runs ON runs.id = steps.run_id
       WHERE steps.workspace_id = ? AND runs.status = 'running'
         AND steps.status IN ('leased', 'running') AND steps.lease_expires_at IS NOT NULL`,
      [this.workspaceId],
    );
    return row?.at ?? undefined;
  }

  private async ensureTask(id: string, title: string): Promise<void> {
    const at = this.now();
    await this.db.run(
      `INSERT INTO tasks(id, workspace_id, title, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'todo', 'system', ?, ?) ON CONFLICT(id) DO NOTHING`,
      [id, this.workspaceId, title, at, at],
    );
  }
}
