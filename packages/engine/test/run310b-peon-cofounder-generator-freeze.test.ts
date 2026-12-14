import { describe, expect, test } from "vitest";
import { peonCofounderGenerator } from "../src/packs/business/cofounder.ts";

describe("peon cofounder generator", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(peonCofounderGenerator)).toBe(true);
  });
});
