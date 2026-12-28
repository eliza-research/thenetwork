import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

function startWorker(file: string) {
  const root = process.env.THENETWORK_VIBESTACK_REPO;
  if (!root) throw new Error("Run the journey through packages/scripts/vibestack.ts");
  const child = spawn(process.execPath, ["--import", "tsx", join(root, "packages/test/fixtures", file)], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      USER: process.env.USER,
      OBSERVATORY_PG_PORT: process.env.OBSERVATORY_PG_PORT,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostics = (diagnostics + chunk).slice(-4000);
  });
  const closed = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) return resolve();
      const message = `${file} exited with ${signal ?? `code ${code}`}`;
      const detail = diagnostics.trim();
      reject(new Error(detail ? `${message}\n${detail}` : message));
    });
  });
  // The current exchange reports a failed process. Disposal awaits the same result.
  void closed.catch(() => {});
  child.stdin.on("error", () => {});

  return {
    async exchange<T>(request: object): Promise<T> {
      child.stdin.write(JSON.stringify(request) + "\n");
      const reply = await Promise.race([replies.next(), closed.then(() => ({ done: true as const }))]);
      if (reply.done) throw new Error(`${file} closed before it replied`);
      const result: { value: T } | { error: string } = JSON.parse(reply.value);
      if ("error" in result) throw new Error(result.error);
      return result.value;
    },
    async close() {
      child.stdin.end();
      await closed;
    },
  };
}

export interface FiledReceipt {
  readonly spec: string;
  readonly effect: string;
  readonly step: string | null;
  readonly event: unknown;
}

type DispatchOutcome = "accepted" | "refused";
type DispatchReply =
  | DispatchOutcome
  | { readonly outcome: DispatchOutcome; readonly receipts?: readonly FiledReceipt[] };

export interface NodeJourneyOptions {
  readonly observeReceipts?: boolean;
}

export function nodeJourney<Event extends { readonly type: string }, State, Output>(
  file: string,
  options?: NodeJourneyOptions,
) {
  let worker: ReturnType<typeof startWorker> | undefined;
  const receiptsByKey = new Map<string, FiledReceipt[]>();
  return {
    async reset() {
      receiptsByKey.clear();
      worker ??= startWorker(file);
      await worker.exchange({ method: "reset" });
    },
    async dispatch(key: string, event: Event) {
      const reply = await worker!.exchange<DispatchReply>({ method: "dispatch", key, event });
      if (typeof reply === "string") {
        receiptsByKey.delete(key);
        return reply;
      }
      receiptsByKey.set(key, reply.receipts ? [...reply.receipts] : []);
      return reply.outcome;
    },
    observe: (key: string) => worker!.exchange<State>({ method: "observe", key }),
    observeOutput: async (key: string) => {
      // Workers for specs without an effects output return `null`; Vibestack v0.7.0 expects `[]`.
      const out = await worker!.exchange<Output>({ method: "observeOutput", key });
      return (out === null ? [] : out) as Output;
    },
    ...(options?.observeReceipts
      ? { observeReceipts: (key: string): readonly FiledReceipt[] => receiptsByKey.get(key) ?? [] }
      : {}),
    async [Symbol.asyncDispose]() {
      await worker?.close();
    },
  };
}
