import { describe, expect, it } from "vitest";
import { opportunityKey } from "../src/attention.ts";
describe("opportunityKey framing", () => {
  it("keeps pipe-shifted participant sets apart and ignores duplicates", () => {
    expect(opportunityKey(["a|b", "c"] as never)).not.toBe(opportunityKey(["a", "b|c"] as never));
    expect(opportunityKey(["b", "a", "a"] as never)).toBe(opportunityKey(["a", "b"] as never));
  });
});
