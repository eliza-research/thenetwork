import { describe, expect, test } from "vitest";
import { classifyYesNo } from "../src/replies.ts";

describe("classifyYesNo plain decline and commitment", () => {
  test("\"not gonna make it\" declines like \"can't make it\"", () => {
    expect(classifyYesNo("not gonna make it")).toBe("no");
    expect(classifyYesNo("not going to make it, sorry")).toBe("no");
    expect(classifyYesNo("not in a million years")).toBe("no");
    expect(classifyYesNo("can't make it")).toBe("no");
  });

  test("\"i'm there\" commits like \"i'll be there\"", () => {
    expect(classifyYesNo("i'm there")).toBe("yes");
    expect(classifyYesNo("we're there")).toBe("yes");
    expect(classifyYesNo("i'll be there")).toBe("yes");
  });

  test("hedged forms still read unsure", () => {
    expect(classifyYesNo("maybe i'm there")).toBe("unsure");
    expect(classifyYesNo("maybe")).toBe("unsure");
  });
});
