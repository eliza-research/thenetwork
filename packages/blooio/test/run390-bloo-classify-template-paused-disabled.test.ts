import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-template-paused-disabled", () => {
  test("bloo-classify-template-paused-disabled", () => {
    expect(classifyFailure(400, "template_paused")).toBe("blocked");
    expect(classifyFailure(503, "template_disabled")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
