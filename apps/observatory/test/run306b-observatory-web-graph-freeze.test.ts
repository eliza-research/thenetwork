import { describe, expect, test } from "vitest";
import { EDGE_STYLE, OPP_INK, PULSE_INK } from "../web/graph.ts";

describe("observatory web graph ink", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(EDGE_STYLE)).toBe(true);
    expect(Object.isFrozen(EDGE_STYLE.knows)).toBe(true);
    expect(Object.isFrozen(OPP_INK)).toBe(true);
    expect(Object.isFrozen(PULSE_INK)).toBe(true);
  });
});
