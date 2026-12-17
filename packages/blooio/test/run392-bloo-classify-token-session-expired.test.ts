import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-token-session-expired", () => {
  test("bloo-classify-token-session-expired", () => {
    expect(classifyFailure(403, "auth_token_expired")).toBe("auth");
    expect(classifyFailure(503, "session_expired")).toBe("auth");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
