import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-template-not-approved-paused", () => {
  test("bloo-classify-template-not-approved-paused", () => {
    expect(classifyFailure(400, "template_not_approved")).toBe("blocked");
    expect(classifyFailure(503, "template_paused")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
    expect(classifyFailure(400, "template-not-approved")).toBe("blocked");
    expect(classifyFailure(503, "template-paused")).toBe("blocked");
  });
});
