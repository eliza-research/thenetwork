import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("planAgainOf no-noun positive idioms", () => {
  test("a yes carrying a no-noun idiom stays yes", () => {
    expect(planAgainOf("yes, no changes")).toBe("yes");
    expect(planAgainOf("yes, no changes needed")).toBe("yes");
    expect(planAgainOf("yes, no objections")).toBe("yes");
    expect(planAgainOf("yes, no issues")).toBe("yes");
    expect(planAgainOf("yes, no problems")).toBe("yes");
    expect(planAgainOf("yes, no problem")).toBe("yes");
    expect(planAgainOf("yes, no worries")).toBe("yes");
    expect(planAgainOf("again, no changes")).toBe("yes");
    expect(planAgainOf("count me in, no changes")).toBe("yes");
    expect(planAgainOf("i'd do it again, no changes")).toBe("yes");
    expect(planAgainOf("yes, no complaints")).toBe("yes");
    expect(planAgainOf("yes, no change needed")).toBe("yes");
    expect(planAgainOf("yes, no rush")).toBe("yes");
  });

  test("the idiom alone is not a yes, and real refusals stay no", () => {
    expect(planAgainOf("no changes")).toBe("unclear");
    expect(planAgainOf("no change needed")).toBe("unclear");
    expect(planAgainOf("no objections")).toBe("unclear");
    expect(planAgainOf("no issues")).toBe("unclear");
    expect(planAgainOf("no problems")).toBe("unclear");
    expect(planAgainOf("no worries")).toBe("unclear");
    expect(planAgainOf("no rush")).toBe("unclear");
    expect(planAgainOf("no, no changes")).toBe("no");
    expect(planAgainOf("yes, no changes but not again")).toBe("no");
    expect(planAgainOf("yes, no issues, but not again")).toBe("no");
  });

  test("a no-rush deferral does not affirm the repeat", () => {
    expect(planAgainOf("yes, no rush to decide")).toBe("unclear");
    expect(planAgainOf("yes, no rush to decide yet")).toBe("unclear");
    expect(planAgainOf("no rush to decide")).toBe("unclear");
  });
});
