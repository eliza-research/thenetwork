import { describe, expect, test } from "vitest";
import { pinProblems } from "../src/checkout.ts";

describe("harness-pinproblems-dirty-stamp", () => {
  test("harness-pinproblems-dirty-stamp", async () => {
    // setup: prepared checkout whose only status lines are the .thenetwork stamp (untracked file or modified)
    expect(pinProblems({ offline: true }).join("\n")).not.toMatch(/dirty/);
  });
});
