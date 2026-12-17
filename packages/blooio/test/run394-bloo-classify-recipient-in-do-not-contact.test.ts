import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-recipient-in-do-not-contact", () => {
  test("bloo-classify-recipient-in-do-not-contact", () => {
    expect(classifyFailure(400, "do_not_contact")).toBe("blocked");
    expect(classifyFailure(503, "suppression_list_match")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
