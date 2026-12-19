import { describe, expect, it } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations fullwidth question marks", () => {
  it("counts fullwidth question marks like ascii ones", () => {
    expect(styleViolations("Up for coffee？ Or tea？")).toContain("more_than_one_question");
    expect(styleViolations("Up for coffee? Or tea？")).toContain("more_than_one_question");
  });
  it("controls: a single question stays clean", () => {
    expect(styleViolations("Up for coffee？")).toEqual([]);
    expect(styleViolations("Up for coffee?")).toEqual([]);
  });
});
