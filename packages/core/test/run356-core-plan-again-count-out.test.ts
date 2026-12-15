import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("core-plan-again-count-out", () => {
  test("core-plan-again-count-out", () => {
    { expect(planAgainOf("count me out")).toBe("no"); expect(planAgainOf("I am out")).toBe("no"); expect(planAgainOf("i'm out")).toBe("no"); }
    { expect(planAgainOf("count me in")).toBe("yes"); expect(planAgainOf("probably not")).toBe("no"); }
  });
});
