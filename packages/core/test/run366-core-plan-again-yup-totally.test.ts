import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("core-plan-again-yup-totally", () => {
  test("core-plan-again-yup-totally", () => {
    expect(planAgainOf("yup")).toBe("yes"); expect(planAgainOf("uh-huh")).toBe("yes"); expect(planAgainOf("totally")).toBe("yes");
    expect(planAgainOf("yes")).toBe("yes"); expect(planAgainOf("nope")).toBe("no"); expect(planAgainOf("totally not")).toBe("no");
  });
});
