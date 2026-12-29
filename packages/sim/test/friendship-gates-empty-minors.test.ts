import { expect, it } from "vitest";
import { officialGates } from "../src/apps/friendship/gates.ts";

it("friendship safety gates do not pass with zero seeds", () => {
  const gates = officialGates([], [], []);
  for (const id of ["minors", "known_adversary", "openness"]) expect(gates.find(g => g.id === id)?.pass).toBe(false);
});
