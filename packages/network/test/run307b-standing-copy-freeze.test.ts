import { describe, expect, test } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("standing copy", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(STANDING_COPY)).toBe(true);
  });
});
