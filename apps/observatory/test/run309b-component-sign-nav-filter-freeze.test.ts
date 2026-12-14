import { describe, expect, test } from "vitest";
import { COMPONENT_SIGN, NAV_FILTER } from "../web/ui.tsx";

describe("score component signs/nav filter map", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(COMPONENT_SIGN)).toBe(true);
    expect(Object.isFrozen(NAV_FILTER)).toBe(true);
  });
});
