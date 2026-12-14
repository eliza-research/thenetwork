import { describe, expect, it } from "vitest";
import { simulatedNameMatcher } from "./simulated-names.ts";

describe("simulatedNameMatcher", () => {
  it("matches a name written in another case", () => {
    const match = simulatedNameMatcher([{ id: "m1" as never, name: "Maya Chen" }]);
    expect(match("maya chen said hi")).toEqual(["m1"]);
    expect(match("MAYA said hi")).toEqual(["m1"]);
  });
});
