import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-quota-exhausted-insufficient", () => {
  test("bloo-classify-quota-exhausted-insufficient", () => {
    expect(classifyFailure(400, "quota_exhausted")).toBe("blocked");
    expect(classifyFailure(503, "insufficient_quota")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
