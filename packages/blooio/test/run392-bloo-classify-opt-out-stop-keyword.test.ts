import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-opt-out-stop-keyword", () => {
  test("bloo-classify-opt-out-stop-keyword", () => {
    expect(classifyFailure(400, "opt_out_received")).toBe("blocked");
    expect(classifyFailure(503, "stop_keyword_received")).toBe("blocked");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
