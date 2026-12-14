import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("blooio-classify-retryafter-nan", () => {
  test("blooio-classify-retryafter-nan", () => {
    expect(classifyFailure(429, undefined, Number.NaN)).toBe("blocked");
    expect(classifyFailure(429, undefined, -5)).toBe("blocked");
    expect(classifyFailure(429, undefined, 1000)).toBe("retryable");
  });
});
