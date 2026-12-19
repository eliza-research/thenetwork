import { describe, expect, test } from "vitest";
import { labArgs } from "../src/lab.ts";

describe("labArgs arms", () => {
  test("each arm is named once in the child arguments, in first-named order", () => {
    const args = labArgs({ arms: ["consent", "push_v2", "consent"], seeds: [1], days: 3, app: "ntwrk" }, 1);
    expect(args).toEqual(["--app", "ntwrk", "--only", "consent,push_v2", "--days", "3", "--seed", "1"]);
  });
  test("distinct arms are passed through unchanged", () => {
    const args = labArgs({ arms: ["push_baseline", "consent"], seeds: [2], days: 5 }, 2);
    expect(args[3]).toBe("push_baseline,consent");
  });
});
