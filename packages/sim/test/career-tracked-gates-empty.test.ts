import { expect, it } from "vitest";
import { trackedGates } from "../src/apps/career/gates.ts";

it("career tracked gates do not pass with zero seeds", () => {
  expect(trackedGates([]).every(g => !g.pass)).toBe(true);
});
