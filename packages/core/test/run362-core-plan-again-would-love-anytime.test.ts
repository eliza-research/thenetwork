import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("core-plan-again-would-love-anytime", () => {
  test("core-plan-again-would-love-anytime", () => {
    { expect(planAgainOf("would love to")).toBe("yes"); expect(planAgainOf("anytime")).toBe("yes"); expect(planAgainOf("gladly")).toBe("yes"); expect(planAgainOf("pass")).toBe("no"); }
    { expect(planAgainOf("count me in")).toBe("yes"); expect(planAgainOf("probably not")).toBe("no"); }
  });
});
