import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-template-not-found-invalid", () => {
  test("bloo-classify-template-not-found-invalid", () => {
    expect(classifyFailure(503, "template_not_found")).toBe("invalid");
    expect(classifyFailure(503, "invalid_template_name")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
