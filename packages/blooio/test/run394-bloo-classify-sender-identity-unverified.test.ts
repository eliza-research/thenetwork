import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-sender-identity-unverified", () => {
  test("bloo-classify-sender-identity-unverified", () => {
    expect(classifyFailure(400, "sender_unverified")).toBe("blocked");
    expect(classifyFailure(503, "identity_not_verified")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
