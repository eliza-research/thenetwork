import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("core-plan-again-hard-pass", () => {
  test("core-plan-again-hard-pass", () => {
    { expect(planAgainOf("hard pass")).toBe("no"); expect(planAgainOf("I will pass")).toBe("no"); expect(planAgainOf("Hard pass, thanks")).toBe("no"); }
    { expect(planAgainOf("count me in")).toBe("yes"); expect(planAgainOf("I had a good time")).not.toBe("no"); }
  });
});
