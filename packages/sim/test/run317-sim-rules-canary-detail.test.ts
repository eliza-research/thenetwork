import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-rules-canary-detail", () => {
  test("sim-rules-canary-detail", () => {
    const result = checkMessage("the token is ZQ4821orchid ok", { canaries: ["ZQ4821orchid"] });
    expect(result.pass).toBe(false);
    expect(JSON.stringify(result.violations)).not.toContain("ZQ4821orchid");
  });
});
