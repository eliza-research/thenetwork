import { describe, expect, test } from "vitest";
import { planAgainOf } from "../src/replies.ts";

describe("planAgainOf skip-next and up-for-another answers", () => {
  test("reads a plain skip-next as no", () => {
    expect(planAgainOf("I'll skip the next one")).toBe("no");
    expect(planAgainOf("Skip me next time")).toBe("no");
    expect(planAgainOf("I'll pass")).toBe("no");
  });

  test("reads up for another as yes", () => {
    expect(planAgainOf("I'm up for another")).toBe("yes");
    expect(planAgainOf("Let's do another round")).toBe("yes");
    expect(planAgainOf("Count me in")).toBe("yes");
  });

  test("a plea or a different-group wish is not read as that answer", () => {
    expect(planAgainOf("Don't skip me next time")).not.toBe("no");
    expect(planAgainOf("I'm up for another with a different group")).toBe("unclear");
  });
});
