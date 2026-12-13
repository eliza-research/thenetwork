import { describe, expect, it } from "vitest";
import { recipientWindowHasher } from "../src/outbound-queue.ts";
describe("recipientWindowHasher secret", () => {
  it("a blank secret throws instead of keying with an empty HMAC key", () => {
    expect(() => recipientWindowHasher("")).toThrow(/non-empty/);
    expect(() => recipientWindowHasher("  ")).toThrow(/non-empty/);
    expect(recipientWindowHasher("s3cret")("+14155550100", "+12125550199")).toHaveLength(64);
  });
});
