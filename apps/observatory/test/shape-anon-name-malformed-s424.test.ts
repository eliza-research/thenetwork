import { describe, expect, test } from "vitest";
import { anonName } from "../src/shape.ts";
describe("anonName in the counts view", () => {
  test("a malformed member id reads as masked, not a crash", () => {
    expect(anonName({} as never)).toBe("Member ••••");
    expect(anonName(["m1"] as never)).toBe("Member ••••");
    expect(anonName(7 as never)).toBe("Member ••••");
    expect(anonName("  ")).toBe("Member ••••");
    expect(anonName(undefined as never)).toBe("Member ••••");
  });
  test("a well-formed member id still shows its tail", () => {
    expect(anonName("mem:abcd1234")).toBe("Member 1234");
  });
});
