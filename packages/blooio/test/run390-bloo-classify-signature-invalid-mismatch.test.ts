import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-signature-invalid-mismatch", () => {
  test("bloo-classify-signature-invalid-mismatch", () => {
    expect(classifyFailure(403, "webhook_signature_invalid")).toBe("auth");
    expect(classifyFailure(503, "signature_mismatch")).toBe("auth");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
