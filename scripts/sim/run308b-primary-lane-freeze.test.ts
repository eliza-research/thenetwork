import { describe, expect, test } from "vitest";
import { PRIMARY_LANE } from "./scale.ts";

describe("primary lane table", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PRIMARY_LANE)).toBe(true);
  });
});
