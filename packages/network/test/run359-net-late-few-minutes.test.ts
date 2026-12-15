import { describe, expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("net-late-few-minutes", () => {
  test("net-late-few-minutes", () => {
    expect(parseLateArrivalReport("running few minutes late").isLate).toBe(true);
    expect(parseLateArrivalReport("running a few minutes late").isLate).toBe(true);
  });
});
