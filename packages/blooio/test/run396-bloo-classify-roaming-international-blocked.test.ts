import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-roaming-international-blocked", () => {
  test("bloo-classify-roaming-international-blocked", () => {
    expect(classifyFailure(400, "roaming_not_enabled")).toBe("blocked");
    expect(classifyFailure(503, "international_sending_blocked")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
