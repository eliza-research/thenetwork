import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-sender-id-originator-not-approved", () => {
  test("bloo-classify-sender-id-originator-not-approved", () => {
    expect(classifyFailure(400, "sender_id_not_approved")).toBe("blocked");
    expect(classifyFailure(503, "originator_not_registered")).toBe("blocked");
    expect(classifyFailure(400, "sender-id-not-approved")).toBe("blocked");
    expect(classifyFailure(400, "SENDER_ID_NOT_APPROVED")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
