import { describe, expect, test } from "vitest";
import { PROGRESSIVE_CANARY_STAGES } from "./canary-controller.ts";

describe("progressive canary stages", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PROGRESSIVE_CANARY_STAGES)).toBe(true);
  });
});
