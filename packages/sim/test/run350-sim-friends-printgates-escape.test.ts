import { describe, expect, test } from "vitest";
import { printGates } from "../src/apps/friends/gates.ts";

describe("sim-friends-printgates-escape", () => {
  test("sim-friends-printgates-escape", () => {
    { const out = printGates("Gates", [{ id: "x", gate: "a | b", value: "1\n2", pass: true }]); expect(out).toContain("a \\| b"); expect(out.split("\n")).toHaveLength(4); }
    { const out = printGates("Gates", [{ id: "x", gate: "plain", value: "1", pass: false }]); expect(out).toContain("| plain | 1 | FAIL |"); }
  });
});
