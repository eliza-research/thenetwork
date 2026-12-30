import { describe, expect, it } from "vitest";
import { FRIENDSHIP_WORKER_STDIO, runBoundedWorkerPool } from "../blocks/friendship.ts";

describe("friendship block worker pool hardening", () => {
  it("ignores child stdout to avoid 64KB pipe deadlocks", () => {
    expect(FRIENDSHIP_WORKER_STDIO).toEqual(["ignore", "ignore", "pipe"]);
  });

  it("waits for in-flight workers to settle before running cleanup and stops scheduling after failure", async () => {
    const events: string[] = [];
    let inflightFinished = false;
    await expect(
      runBoundedWorkerPool(
        [0, 1, 2, 3],
        2,
        async (task) => {
          events.push(`start:${task}`);
          if (task === 0) {
            await new Promise((r) => setTimeout(r, 10));
            throw new Error("worker-0 failed");
          }
          await new Promise((r) => setTimeout(r, 40));
          inflightFinished = true;
          events.push(`done:${task}`);
          return task;
        },
        () => {
          events.push(`cleanup:inflightFinished=${inflightFinished}`);
        },
      ),
    ).rejects.toThrow("worker-0 failed");

    expect(inflightFinished).toBe(true);
    expect(events).toContain("cleanup:inflightFinished=true");
    // Tasks 2 and 3 should not be scheduled after task 0 failed.
    expect(events).not.toContain("start:2");
    expect(events).not.toContain("start:3");
  });
});
