import { describe, expect, test } from "vitest";
import { opportunityKey } from "../src/attention.ts";

describe("opportunityKey", () => {
  test("different participant sets never alias", () => {
    expect(opportunityKey(["a|b", "c"] as never)).not.toBe(opportunityKey(["a", "b|c"] as never));
  });
  test("order and duplicates do not change the key", () => {
    expect(opportunityKey(["b", "a", "a"] as never)).toBe(opportunityKey(["a", "b"] as never));
  });
});
