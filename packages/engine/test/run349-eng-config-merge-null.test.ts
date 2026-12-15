import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";

describe("eng-config-merge-null", () => {
  test("eng-config-merge-null", () => {
    const cfg = resolveConfig({ judge: null } as never);
    expect(cfg.judge).toBeDefined();
    expect(resolveConfig({}).exploration.rate).toBe(cfg.exploration.rate);
  });
  test("run350 follow-up", () => {
    const cfg = resolveConfig({ judge: ["x"] } as never);
    expect(cfg.judge).toEqual(resolveConfig({}).judge);
    expect(Object.keys(cfg.judge)).not.toContain("0");
  });
});

