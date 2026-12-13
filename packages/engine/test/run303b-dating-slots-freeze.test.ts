import { describe, expect, test } from "vitest";
import { SLOTS } from "../src/packs/dating/profile.ts";

describe("dating slots freeze", () => {
  test("the slot list is frozen", () => {
    expect(Object.isFrozen(SLOTS)).toBe(true);
    expect(() => (SLOTS as unknown as string[]).push("mon_night")).toThrow();
    expect(SLOTS).toContain("sat_day");
  });
});
