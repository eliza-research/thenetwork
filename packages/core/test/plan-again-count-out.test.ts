import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("planAgainOf count-out and emphatic-in answers", () => {
  test("reads a plain first-person opt-out as no", () => {
    expect(planAgainOf("count me out")).toBe("no");
    expect(planAgainOf("I'll sit this one out")).toBe("no");
    expect(planAgainOf("I have to sit this one out")).toBe("no");
    expect(planAgainOf("I'm out")).toBe("no");
    expect(planAgainOf("I'm out for this one")).toBe("no");
    expect(planAgainOf("No worries, count me out")).toBe("no");
  });

  test("reads an emphatic opt-in as yes, like the plain form", () => {
    expect(planAgainOf("I'm so in")).toBe("yes");
    expect(planAgainOf("I'm all in")).toBe("yes");
    expect(planAgainOf("I am totally in")).toBe("yes");
    expect(planAgainOf("I'm in")).toBe("yes");
    expect(planAgainOf("count me in")).toBe("yes");
  });

  test("a plea, a trip, or a different-group wish is not read as that answer", () => {
    expect(planAgainOf("don't count me out")).not.toBe("no");
    expect(planAgainOf("don't sit this one out")).not.toBe("no");
    expect(planAgainOf("I'm out of town that week")).not.toBe("no");
    expect(planAgainOf("I'm all in with a different group")).toBe("unclear");
    expect(planAgainOf("I'm so into it")).not.toBe("yes");
  });
});
