import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-consent-missing-opt-in", () => {
  test("bloo-classify-consent-missing-opt-in", () => {
    expect(classifyFailure(400, "consent_missing")).toBe("blocked");
    expect(classifyFailure(503, "opt_in_required")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
