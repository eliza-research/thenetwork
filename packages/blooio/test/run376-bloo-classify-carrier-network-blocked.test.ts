import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-carrier-network-blocked", () => {
  test("bloo-classify-carrier-network-blocked", () => {
    expect(classifyFailure(400, "carrier_blocked")).toBe("blocked");
    expect(classifyFailure(503, "network_blocked")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
