import type { Readable, Writable } from "node:stream";
import { checkHubUrl, runOverSocket } from "./ws-runner";

/**
 * How a runner process reaches its hub: over its own stdin/stdout (started by ssh), or, with AR_HUB_URL, by calling the hub.
 * The token leaves the environment before anything runs, so the CLIs and commands a worker starts do not inherit it.
 */
export async function startRunner(makeRunner: (input: Readable, output: Writable) => { run(): Promise<void> }, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = env.AR_HUB_URL, token = env.AR_RUNNER_TOKEN;
  delete env.AR_HUB_URL;
  delete env.AR_RUNNER_TOKEN;
  if (!url) return makeRunner(process.stdin, process.stdout).run();
  if (!token) throw new Error("Có AR_HUB_URL nhưng thiếu AR_RUNNER_TOKEN");
  await runOverSocket({ url: checkHubUrl(url, env.AR_HUB_ALLOW_PLAIN === "1"), token, makeRunner, log: (t) => console.error(t) });
}
