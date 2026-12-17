import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-balance-credits-low", () => {
  test("bloo-classify-balance-credits-low", () => {
    expect(classifyFailure(400, "account_balance_low")).toBe("blocked");
    expect(classifyFailure(503, "insufficient_credits")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
