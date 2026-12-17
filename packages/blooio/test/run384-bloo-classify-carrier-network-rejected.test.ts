import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-carrier-network-rejected", () => {
  test("bloo-classify-carrier-network-rejected", () => {
    expect(classifyFailure(400, "carrier_rejected")).toBe("blocked");
    expect(classifyFailure(503, "network_rejected")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
