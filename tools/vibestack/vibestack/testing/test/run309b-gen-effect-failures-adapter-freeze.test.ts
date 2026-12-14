import { describe, expect, test } from "vitest";
import { ADAPTER, FAILURES } from "../../gen/effect-ts.ts";

describe("gen effect failures/adapter names", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FAILURES)).toBe(true);
    expect(Object.isFrozen(ADAPTER)).toBe(true);
  });
});
