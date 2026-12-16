import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-opted-out", () => {
  test("bloo-classify-opted-out", () => {
    expect(classifyFailure(400, "recipient_opted_out")).toBe("blocked");
    expect(classifyFailure(403, "user_blocked")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
