import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-negative-retry", () => {
  test("bloo-classify-negative-retry", () => {
    expect(classifyFailure(429, undefined, -1)).toBe("blocked"); expect(classifyFailure(429, undefined, Number.NaN)).toBe("blocked");
    expect(classifyFailure(429, undefined, 0)).toBe("retryable"); expect(classifyFailure(429, undefined)).toBe("blocked");
  });
});
