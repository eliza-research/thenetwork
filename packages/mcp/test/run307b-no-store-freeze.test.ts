import { describe, expect, test } from "vitest";
import { NO_STORE } from "../src/util.ts";

describe("no-store headers", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(NO_STORE)).toBe(true);
  });
});
