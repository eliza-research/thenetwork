import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-insufficient-balance-credits", () => {
  test("bloo-classify-insufficient-balance-credits", () => {
    expect(classifyFailure(400, "insufficient_balance")).toBe("blocked");
    expect(classifyFailure(503, "credits_exhausted")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
