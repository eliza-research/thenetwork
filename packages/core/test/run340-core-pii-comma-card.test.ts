import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-comma-card", () => {
  test("core-pii-comma-card", () => {
    const out = maskPii("card 4111,1111,1111,1111 end"); expect(out).not.toContain("4111"); expect(out).toContain("[number]");
    expect(maskPii("see you at 7, bring 2 chairs")).toContain("7");
  });
});
