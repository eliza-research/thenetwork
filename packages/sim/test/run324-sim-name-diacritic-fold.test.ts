import { describe, expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";

describe("sim-name-diacritic-fold", () => {
  test("sim-name-diacritic-fold", () => {
    const match = simulatedNameMatcher([{ id: "m1", name: "José Alvarez" }] as never);
    expect(match("Jose said yes")).toEqual(["m1"]);
    expect(match("José said yes")).toEqual(["m1"]);
    expect(match("Maria said yes")).toEqual([]);
  });
});
