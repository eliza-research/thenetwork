import { describe, expect, test } from "vitest";
import { computeBurtBrokerage } from "../src/leiden.ts";

describe("computeBurtBrokerage huge weights", () => {
  test("two huge equal weights split evenly instead of overflowing the total", () => {
    const pos = new Map([
      ["alice", new Map([["bob", 1e308], ["carol", 1e308]])],
      ["bob", new Map([["alice", 1]])],
      ["carol", new Map([["alice", 1]])],
    ]);
    expect(computeBurtBrokerage(["alice"], pos, new Set()).get("alice")).toBe(0.5);
  });

  test("ordinary equal weights keep the same score", () => {
    const pos = new Map([
      ["alice", new Map([["bob", 1], ["carol", 1]])],
      ["bob", new Map([["alice", 1]])],
      ["carol", new Map([["alice", 1]])],
    ]);
    expect(computeBurtBrokerage(["alice"], pos, new Set()).get("alice")).toBe(0.5);
  });
});
