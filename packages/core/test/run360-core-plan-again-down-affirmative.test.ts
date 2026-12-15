import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("core-plan-again-down-affirmative", () => {
  test("core-plan-again-down-affirmative", () => {
    { expect(planAgainOf("down for it")).toBe("yes"); expect(planAgainOf("affirmative")).toBe("yes"); expect(planAgainOf("negative")).toBe("no"); }
    { expect(planAgainOf("count me in")).toBe("yes"); expect(planAgainOf("probably not")).toBe("no"); }
  });
});
