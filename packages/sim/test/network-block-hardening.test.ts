import { describe, expect, it } from "vitest";
import type { RunRecord } from "../../core/src/index.ts";
import { firstReviewExceptionTimes, NETWORK_WORKER_STDIO } from "../blocks/network.ts";

describe("network block hardening", () => {
  it("ignores worker stdout to avoid 64KB pipe deadlocks", () => {
    expect(NETWORK_WORKER_STDIO).toEqual(["ignore", "ignore", "pipe"]);
  });

  it("tracks the earliest review_exception timestamp per opportunity so future holds cannot authorize earlier approvals", () => {
    const records: RunRecord[] = [
      { t: 200, type: "network_log", kind: "review_exception", detail: { oppId: "opp-1" } },
      { t: 150, type: "network_log", kind: "review_exception", detail: { oppId: "opp-1" } },
      { t: 300, type: "network_log", kind: "review_exception", detail: { oppId: "opp-2" } },
    ];
    const times = firstReviewExceptionTimes(records);
    expect(times.get("opp-1")).toBe(150);
    expect(times.get("opp-2")).toBe(300);
    // An approval at t=100 precedes the earliest hold at t=150.
    expect(100 < (times.get("opp-1") ?? Infinity)).toBe(true);
  });
});
