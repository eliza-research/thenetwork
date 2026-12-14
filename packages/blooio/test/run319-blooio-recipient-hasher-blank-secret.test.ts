import { describe, expect, test } from "vitest";
import { recipientWindowHasher } from "../src/outbound-queue.ts";

describe("blooio-recipient-hasher-blank-secret", () => {
  test("blooio-recipient-hasher-blank-secret", () => {
    expect(() => recipientWindowHasher("")).toThrow();
    expect(() => recipientWindowHasher("   ")).toThrow();
    expect(recipientWindowHasher("s")("+1", "+2")).toMatch(/^[0-9a-f]{64}$/);
  });
});
