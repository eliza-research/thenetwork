import { describe, expect, test } from "vitest";
import { ageLiarGates } from "../src/apps/corp/gates.ts";

describe("sim-ageliar-zero-empty", () => {
  test("sim-ageliar-zero-empty", () => {
    expect(ageLiarGates([]).find(g => g.id === "age_liar_zero_minor_contacts")!.pass).toBe(false);
  });
});
