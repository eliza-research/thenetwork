import { describe, expect, test } from "vitest";
import { opportunityKey } from "../src/attention.ts";

describe("eng-opportunity-key-separator", () => {
  test("eng-opportunity-key-separator", () => {
    expect(opportunityKey(["a|b", "c"] as never)).not.toBe(opportunityKey(["a", "b|c"] as never)); expect(opportunityKey(["a", "a", "b"] as never)).toBe(opportunityKey(["b", "a"] as never));
    expect(opportunityKey(["b", "a"] as never)).toBe(opportunityKey(["a", "b"] as never));
  });
});
