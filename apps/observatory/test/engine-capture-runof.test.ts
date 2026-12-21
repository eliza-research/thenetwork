import { describe, expect, test, vi } from "vitest";

vi.mock("@thenetwork/engine", () => ({
  runEngine: async () => ({ proposals: [{ id: "p1" }], runLog: {} }),
}));
vi.mock("@thenetwork/network/service/run-summary", () => ({
  summarizeRun: () => ({ id: "run-2" }),
  storedRunSummary: (stored: unknown) => stored,
}));

import { CapturingEngine } from "../src/engineCapture.ts";

describe("CapturingEngine runOf", () => {
  test("a new run replaces the previous run's proposal ids", async () => {
    const engine = new CapturingEngine(() => {});
    engine.runOf.set("stale-proposal", "run-1");
    await engine.propose({ now: 0 } as never);
    expect(engine.runOf.get("stale-proposal")).toBeUndefined();
    expect(engine.runOf.get("p1")).toBe("run-2");
    expect(engine.runOf.size).toBe(1);
  });
});
