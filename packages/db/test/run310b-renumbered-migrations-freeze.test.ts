import { describe, expect, test } from "vitest";
import { RENUMBERED } from "../migrate.ts";

describe("renumbered migrations", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(RENUMBERED)).toBe(true);
    expect(Object.isFrozen(RENUMBERED[0])).toBe(true);
  });
});
