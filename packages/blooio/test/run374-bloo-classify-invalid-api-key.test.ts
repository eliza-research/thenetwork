import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-invalid-api-key", () => {
  test("bloo-classify-invalid-api-key", () => {
    expect(classifyFailure(403, "invalid_api_key")).toBe("auth");
    expect(classifyFailure(503, "api_key_revoked")).toBe("auth");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
