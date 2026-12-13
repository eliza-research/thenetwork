import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("plans copy blank lines", () => {
  it("blank idea lines are dropped from the list", () => {
    expect(copy.plans(["  ", "Gallery night", ""])).toBe(
      "A few ideas nearby: Gallery night. Want me to see if anyone else is up for one of them?",
    );
    expect(copy.plansNoOffer([" ", "Gallery night"])).toBe("A few ideas nearby: Gallery night. Happy to suggest more anytime.");
  });
  it("no surviving ideas says so instead of listing empties", () => {
    expect(copy.plans([" ", ""])).toBe("No ideas nearby yet. Want me to keep looking?");
    expect(copy.plansNoOffer([])).toBe("No ideas nearby yet. Happy to suggest more anytime.");
    expect(copy.plans(["Gallery night", "Trivia"])).toContain("Gallery night; Trivia.");
  });
});
