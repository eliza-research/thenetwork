import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-attachment-virus-scan-failed", () => {
  test("bloo-classify-attachment-virus-scan-failed", () => {
    expect(classifyFailure(503, "attachment_scan_failed")).toBe("invalid");
    expect(classifyFailure(503, "virus_detected")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
