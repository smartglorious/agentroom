import type { CheckDef, CheckResult } from "../core/checks";
import type { CheckTarget, HostManager } from "../remote/host";
import { AgentAdapter, TurnRequest, TurnResult } from "./types";

/** Runs the turn on the machine named in `req.remote` (through its runner over ssh). */
export class RemoteAdapter implements AgentAdapter {
  constructor(private hosts: HostManager) {}

  runTurn(req: TurnRequest): Promise<TurnResult> {
    return this.hosts.runTurn(req);
  }

  runCheck(target: CheckTarget, name: string, def: CheckDef, signal: AbortSignal): Promise<CheckResult> {
    return this.hosts.runCheck(target, name, def, signal);
  }
}
