import { describe, expect, test } from "vitest";
import { recipientWindowHasher } from "../src/outbound-queue.ts";

describe("bloo-recipient-hasher-blank", () => {
  test("bloo-recipient-hasher-blank", () => {
    const hash = recipientWindowHasher("secret");
    expect(() => hash("", "+15551234567")).toThrow(); expect(() => hash("+18087881821", " ")).toThrow();
    expect(hash("+18087881821", "+15551234567")).toHaveLength(64);
  });
});
