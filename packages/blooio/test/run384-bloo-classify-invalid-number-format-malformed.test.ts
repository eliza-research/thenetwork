import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-invalid-number-format-malformed", () => {
  test("bloo-classify-invalid-number-format-malformed", () => {
    expect(classifyFailure(503, "invalid_number_format")).toBe("invalid");
    expect(classifyFailure(503, "malformed_recipient")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
