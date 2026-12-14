import { describe, expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";

describe("sim-simulated-names-case", () => {
  test("sim-simulated-names-case", () => {
    const match = simulatedNameMatcher([{ id: "m1" as never, name: "Maya Chen" }]); expect(match("maya chen met MAYA")).toEqual(["m1"]);
    const match = simulatedNameMatcher([{ id: "m1" as never, name: "Maya Chen" }, { id: "m2" as never, name: "Maya Patel" }]); expect(match("maya")).toEqual([]); expect(match("Maya Patel")).toEqual(["m2"]);
  });
});
