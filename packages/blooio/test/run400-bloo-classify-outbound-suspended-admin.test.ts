import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-outbound-suspended-admin", () => {
  test("bloo-classify-outbound-suspended-admin", () => {
    expect(classifyFailure(400, "outbound_suspended")).toBe("blocked");
    expect(classifyFailure(503, "sending_paused_by_admin")).toBe("blocked");
    expect(classifyFailure(400, "outbound-suspended")).toBe("blocked");
    expect(classifyFailure(400, "OUTBOUND_SUSPENDED")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
