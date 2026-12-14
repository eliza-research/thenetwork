import { describe, expect, test } from "vitest";
import { STUDIO_VIEWS } from "../src/page/studio.ts";

describe("studio views", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(STUDIO_VIEWS)).toBe(true);
  });
});
