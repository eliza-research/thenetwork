import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("planAgainOf plain answers", () => {
  test("reads plain affirmative idioms as yes", () => {
    expect(planAgainOf("of course")).toBe("yes");
    expect(planAgainOf("in a heartbeat")).toBe("yes");
    expect(planAgainOf("any day")).toBe("yes");
    expect(planAgainOf("any day of the week")).toBe("yes");
    expect(planAgainOf("yes")).toBe("yes");
  });

  test("reads plain decline idioms as no", () => {
    expect(planAgainOf("hard pass")).toBe("no");
    expect(planAgainOf("count me out")).toBe("no");
    expect(planAgainOf("of course not")).toBe("no");
    expect(planAgainOf("i'll pass")).toBe("no");
  });

  test("a hedged answer stays unclear", () => {
    expect(planAgainOf("maybe")).toBe("unclear");
    expect(planAgainOf("not sure")).toBe("unclear");
  });
});

test("a plain repeat answer preserves refusals, unrelated comments and attendance context", () => {
  expect(planAgainOf("of course, absolutely not")).toBe("no");
  expect(planAgainOf("of course it was nice")).toBe("unclear");
  expect(planAgainOf("hard pass, absolutely")).toBe("no");
  expect(planAgainOf("any day, didn't make it")).toBe("unclear");
});
