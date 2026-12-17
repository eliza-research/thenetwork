import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-authentication-credentials-expired", () => {
  test("bloo-classify-authentication-credentials-expired", () => {
    expect(classifyFailure(403, "authentication_failed")).toBe("auth");
    expect(classifyFailure(503, "credentials_expired")).toBe("auth");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
