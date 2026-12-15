import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("core-plan-again-would-love", () => {
  test("core-plan-again-would-love", () => {
    { expect(planAgainOf("I would love to")).toBe("yes"); expect(planAgainOf("we would love to")).toBe("yes"); expect(planAgainOf("would love to!")).toBe("yes"); }
    { expect(planAgainOf("probably not")).toBe("no"); expect(planAgainOf("love to")).toBe("yes"); }
  });
});
