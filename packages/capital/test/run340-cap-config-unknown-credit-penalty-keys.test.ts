import { describe, expect, test } from "vitest";
import { capitalConfigProblems, DEFAULT_CAPITAL } from "../src/config.ts";

describe("cap-config-unknown-credit-penalty-keys", () => {
  test("cap-config-unknown-credit-penalty-keys", () => {
    const cfg = structuredClone(DEFAULT_CAPITAL) as never as Record<string, Record<string, number>>; cfg.credit!.vouchh = 5; cfg.penalty!.abus = 5;
    expect(capitalConfigProblems(cfg as never).join(" ")).toContain("credit.vouchh");
    expect(capitalConfigProblems(cfg as never).join(" ")).toContain("penalty.abus");
    expect(capitalConfigProblems(DEFAULT_CAPITAL)).toEqual([]);
  });
});
