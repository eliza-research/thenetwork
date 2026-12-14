import { describe, expect, test } from "vitest";
import { EMULATE_DEFAULT_PORTS } from "./lib/emulate-stack.ts";

describe("emulate stack default ports", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(EMULATE_DEFAULT_PORTS)).toBe(true);
  });
});
