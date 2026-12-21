import { describe, expect, test } from "vitest";
import { reportQueue } from "../src/health.ts";

const row = (id: string, at: number) => ({ id, kind: "other" as const, reporterId: "a", subjectId: "b", at, status: "open" as const });

describe("report queue duplicates", () => {
  test("the same report listed twice queues once and is not its own prior", () => {
    const q = reportQueue(10_000, [row("r1", 1_000), row("r1", 1_000), row("r2", 2_000)]);
    expect(q.map(r => r.id)).toEqual(["r1", "r2"]);
    expect(q.find(r => r.id === "r2")?.priorReports).toBe(1);
  });
});
