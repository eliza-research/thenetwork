import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("blooio-classify-impossible-status", () => {
  test("blooio-classify-impossible-status", () => {
    expect(classifyFailure(999, undefined)).toBe("invalid");
    expect(classifyFailure(500.5, undefined)).toBe("invalid");
    expect(classifyFailure(503, undefined)).toBe("retryable");
    expect(classifyFailure(429, undefined, 1000)).toBe("retryable");
  });
});
