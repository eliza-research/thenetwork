import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-number-blacklisted-suppressed", () => {
  test("bloo-classify-number-blacklisted-suppressed", () => {
    expect(classifyFailure(400, "number_blacklisted")).toBe("blocked");
    expect(classifyFailure(503, "recipient_suppressed")).toBe("blocked");
    expect(classifyFailure(400, "number-blacklisted")).toBe("blocked");
    expect(classifyFailure(400, "NUMBER_BLACKLISTED")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
