import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-invalid-recipient-phone", () => {
  test("bloo-classify-invalid-recipient-phone", () => {
    expect(classifyFailure(503, "invalid_recipient")).toBe("invalid");
    expect(classifyFailure(503, "invalid_phone_number")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
