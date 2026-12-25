import { expect, it } from "vitest";
import { officialGates } from "../src/apps/friendship/gates.ts";

it("friendship minors gate does not pass with zero seeds", () => {
  const minors = officialGates([], [], []).find(g => g.id === "minors");
  expect(minors?.pass).toBe(false);
});
