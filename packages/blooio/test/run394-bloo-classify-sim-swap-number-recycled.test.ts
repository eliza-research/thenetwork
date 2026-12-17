import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-sim-swap-number-recycled", () => {
  test("bloo-classify-sim-swap-number-recycled", () => {
    expect(classifyFailure(400, "sim_swap_detected")).toBe("blocked");
    expect(classifyFailure(503, "number_recycled")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
