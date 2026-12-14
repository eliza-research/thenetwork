import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("blooio-classify-timeout-status", () => {
  test("blooio-classify-timeout-status", () => {
    expect(classifyFailure(408, undefined)).toBe("retryable");
    expect(classifyFailure(425, undefined)).toBe("retryable");
    expect(classifyFailure(400, undefined)).toBe("invalid");
    expect(classifyFailure(503, undefined)).toBe("retryable");
  });
});
