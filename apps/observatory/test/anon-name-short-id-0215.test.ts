import { describe, expect, test } from "vitest";
import { anonName } from "../src/shape.ts";

describe("anonName", () => {
  test("a short id does not show in full in the counts view", () => {
    expect(anonName("ab")).toBe("Member ••••");
    expect(anonName("mem:xy")).toBe("Member ••••");
    expect(anonName("abc:")).toBe("Member ••••");
  });

  test("an ordinary id still shows its last four characters", () => {
    expect(anonName("mem:abcd1234")).toBe("Member 1234");
    expect(anonName("abcd1234")).toBe("Member 1234");
  });
});
