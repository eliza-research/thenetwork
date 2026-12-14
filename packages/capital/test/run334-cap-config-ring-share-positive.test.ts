import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("cap-config-ring-share-positive", () => {
  test("cap-config-ring-share-positive", () => {
    expect(() => resolveCapital({ detection: { ringShare: 0 } })).toThrow(/ringShare/);
    expect(resolveCapital({ detection: { ringShare: 0.6 } }).detection.ringShare).toBe(0.6);
    expect(() => resolveCapital({ detection: { ringShare: 1.5 } })).toThrow(/ringShare/);
  });
});
