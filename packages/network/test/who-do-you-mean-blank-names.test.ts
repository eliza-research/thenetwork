import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("whoDoYouMean blank/duplicate names", () => {
  it("drops blank and duplicate names from the choices", () => {
    expect(copy.whoDoYouMean(["  ", "Maya", "Maya", " Sam "])).toBe(
      "Who do you mean: Maya or Sam? Reply with the name and I'll take care of it.",
    );
  });
  it("all-blank names ask the generic question", () => {
    expect(copy.whoDoYouMean([" ", ""])).toBe("Who do you mean? Reply with their first name and I'll take care of it.");
    expect(copy.whoDoYouMean([])).toBe("Who do you mean? Reply with their first name and I'll take care of it.");
    expect(copy.whoDoYouMean(["Maya", "Sam"])).toBe("Who do you mean: Maya or Sam? Reply with the name and I'll take care of it.");
  });
});
