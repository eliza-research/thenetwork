import { describe, expect, test } from "vitest";
import { recipientWindowHasher } from "../src/outbound-queue.ts";

describe("bloo-hasher-padded-line-recipient", () => {
  test("bloo-hasher-padded-line-recipient", () => {
    const hash = recipientWindowHasher("secret");
    expect(hash(" +12125550101 ", " +15551234567 ")).toBe(hash("+12125550101", "+15551234567"));
    expect(hash("+12125550101", "+15551234568")).not.toBe(hash("+12125550101", "+15551234567"));
  });
});
