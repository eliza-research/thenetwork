import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

describe("net-reliability-provisional-twice", () => {
  test("net-reliability-provisional-twice", () => {
    const once = recordReliabilityChange({} as never, "provisional_no_show");
    const twice = recordReliabilityChange(once, "provisional_no_show");
    expect(twice.strikes).toBe(once.strikes);
    expect(twice.provisionalNoShow).toBe(true);
  });
});
