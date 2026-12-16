import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-template-not-approved", () => {
  test("bloo-classify-template-not-approved", () => {
    expect(classifyFailure(503, "template_not_approved")).toBe("invalid");
    expect(classifyFailure(503, "template_rejected")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
