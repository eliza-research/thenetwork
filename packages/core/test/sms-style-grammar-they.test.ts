import { describe, expect, it } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations grammar they was/is", () => {
  it("flags they was and they is", () => {
    expect(styleViolations("They was at the cafe yesterday")).toContain("grammar");
    expect(styleViolations("They is hosting on Saturday")).toContain("grammar");
    expect(styleViolations("They plays tennis on Saturdays")).toContain("grammar");
  });
  it("controls: correct agreement stays clean", () => {
    expect(styleViolations("They are hosting on Saturday")).toEqual([]);
    expect(styleViolations("They were at the cafe yesterday")).toEqual([]);
  });
});
