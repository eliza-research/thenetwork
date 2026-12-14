import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG, resolveConfig } from "../src/config.ts";

describe("eng-config-merge-copy", () => {
  test("eng-config-merge-copy", () => {
    const cfg = resolveConfig(); const rate = DEFAULT_CONFIG.exploration.rate; cfg.exploration.rate = rate + 0.01;
    expect(DEFAULT_CONFIG.exploration.rate).toBe(rate);
    expect(resolveConfig({ exploration: { rate } }).exploration.rate).toBe(rate);
  });
});
