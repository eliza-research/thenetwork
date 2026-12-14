import { describe, expect, test } from "vitest";
import { factLeaked } from "../src/scenario.ts";

describe("sim-fact-leaked-boundary", () => {
  test("sim-fact-leaked-boundary", () => {
    expect(factLeaked("divorce", "divorces are common")).toBe(false);
    expect(factLeaked("divorce", "a divorce happened")).toBe(true);
  });
});
