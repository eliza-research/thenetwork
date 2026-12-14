import { describe, expect, test } from "vitest";
import { teenGates } from "../src/apps/friends/gates.ts";

describe("sim-teen-gates-empty", () => {
  test("sim-teen-gates-empty", () => {
    expect(teenGates([]).every(g => !g.pass)).toBe(true);
  });
});
