import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("cap-config-ring-max-size-pair", () => {
  test("cap-config-ring-max-size-pair", () => {
    expect(() => resolveCapital({ detection: { ringMaxSize: 1 } })).toThrow("ringMaxSize");
    expect(resolveCapital({ detection: { ringMaxSize: 6 } }).detection.ringMaxSize).toBe(6);
  });
});
