import { describe, expect, test } from "vitest";
import { reportQueue } from "../src/health.ts";

const row = (id: string, at: number) => ({ id, subjectId: "member-1", kind: "spam", at, status: "open" });

describe("reportQueue duplicated rows", () => {
  test("the same report listed twice appears once and counts once as a prior", () => {
    const queue = reportQueue(10_000, [row("1", 1_000), row("1", 1_000), row("2", 2_000)] as never);
    expect(queue.map(r => [r.id, r.priorReports])).toEqual([["1", 0], ["2", 1]]);
  });

  test("distinct reports keep their order and prior counts", () => {
    const queue = reportQueue(10_000, [row("2", 2_000), row("1", 1_000)] as never);
    expect(queue.map(r => [r.id, r.priorReports])).toEqual([["1", 0], ["2", 1]]);
  });
});
