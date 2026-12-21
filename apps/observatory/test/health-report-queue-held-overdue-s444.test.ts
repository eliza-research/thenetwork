import { describe, expect, test } from "vitest";
import { reportQueue } from "../src/health.ts";

describe("safety report queue overdue", () => {
  test("a held report past its due time is overdue, like a held case", () => {
    const rows = reportQueue(10_000_000_000, [
      { id: "held1", kind: "other", reporterId: "a", subjectId: "b", at: 0, status: "held" },
      { id: "done1", kind: "other", reporterId: "a", subjectId: "b", at: 0, status: "dismissed" },
    ] as never);
    expect(rows.find(r => r.id === "held1")?.overdue).toBe(true);
    expect(rows.find(r => r.id === "done1")?.overdue).toBe(false);
  });
});
