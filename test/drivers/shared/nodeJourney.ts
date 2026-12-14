import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

function startWorker(file: string) {
  const root = process.env.THENETWORK_VIBESTACK_REPO;
  if (!root) throw new Error("Run the journey through scripts/vibestack.ts");
  const child = spawn(process.execPath, ["--import", "tsx", join(root, "test/fixtures", file)], {
    cwd: root,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, USER: process.env.USER },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostics = (diagnostics + chunk).slice(-4000);
  });
  let exited = false;
  const closed = new Promise<void>((resolve, reject) => {
    child.on("error", (error) => { exited = true; reject(error); });
    child.on("close", (code, signal) => {
      exited = true;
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
    get exited() { return exited; },
    async exchange<T>(request: object): Promise<T> {
      child.stdin.write(JSON.stringify(request) + "\n");
      const reply = await Promise.race([replies.next(), closed.then(() => ({ done: true as const }))]);
      if (reply.done) { exited = true; throw new Error(`${file} closed before it replied`); }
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
      if (worker?.exited) worker = undefined;
      worker ??= startWorker(file);
      try {
        await worker.exchange({ method: "reset" });
      } catch (error) {
        if (!worker.exited) throw error;
        worker = startWorker(file);
        await worker.exchange({ method: "reset" });
      }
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
    observeOutput: (key: string) => worker!.exchange<Output>({ method: "observeOutput", key }),
    ...(options?.observeReceipts
      ? { observeReceipts: (key: string): readonly FiledReceipt[] => receiptsByKey.get(key) ?? [] }
      : {}),
    async [Symbol.asyncDispose]() {
      const closing = worker;
      worker = undefined;
      await closing?.close();
    },
  };
}
