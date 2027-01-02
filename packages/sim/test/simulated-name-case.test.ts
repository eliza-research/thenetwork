import { expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";

test("a lowercase mention matches, while an ambiguous first name still resolves to nobody", () => {
  const match = simulatedNameMatcher([
    { id: "m1", name: "Maya Chen" },
    { id: "m2", name: "Maya Lopez" },
  ] as never);
  expect(match("maya chen said hi")).toEqual(["m1"]);
  expect(match("Maya Chen said hi")).toEqual(["m1"]);
  expect(match("maya said hi")).toEqual([]);
});
