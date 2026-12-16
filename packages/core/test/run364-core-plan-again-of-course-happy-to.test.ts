import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("core-plan-again-of-course-happy-to", () => {
  test("core-plan-again-of-course-happy-to", () => {
    expect(planAgainOf("of course")).toBe("yes"); expect(planAgainOf("happy to")).toBe("yes"); expect(planAgainOf("glad to")).toBe("yes"); expect(planAgainOf("probably not")).toBe("no");
    expect(planAgainOf("count me in")).toBe("yes"); expect(planAgainOf("not really")).toBe("no");
  });
});
