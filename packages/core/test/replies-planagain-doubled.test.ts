import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("planAgainOf doubled final letters", () => {
  for (const text of ["yepp", "yeahh", "yess", "suree", "yepp!", "yeahh, again"]) {
    test(`"${text}" reads as a plan-repeat yes, like its single-letter form`, () => {
      expect(planAgainOf(text)).toBe("yes");
    });
  }
  for (const text of ["nahh", "nopee"]) {
    test(`"${text}" reads as a plan-repeat no, like its single-letter form`, () => {
      expect(planAgainOf(text)).toBe("no");
    });
  }
  test("single forms and lookalikes are unchanged", () => {
    expect(planAgainOf("yep")).toBe("yes");
    expect(planAgainOf("yes")).toBe("yes");
    expect(planAgainOf("nah")).toBe("no");
    expect(planAgainOf("yepper")).toBe("unclear");
    expect(planAgainOf("surelyy")).toBe("unclear");
    expect(planAgainOf("yeah no")).toBe("no");
  });
});
