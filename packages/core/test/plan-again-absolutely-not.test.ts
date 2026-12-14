import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("planAgainOf intensifier-plus-not forms", () => {
  test("an intensified not declines, like probably not", () => {
    for (const reply of ["absolutely not", "definitely not", "certainly not", "surely not", "not a chance"]) {
      expect(planAgainOf(reply), reply).toBe("no");
    }
  });

  test("the bare intensifiers still accept", () => {
    expect(planAgainOf("absolutely")).toBe("yes");
    expect(planAgainOf("definitely")).toBe("yes");
  });
});
