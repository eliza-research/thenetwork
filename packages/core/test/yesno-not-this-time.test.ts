import { describe, expect, test } from "vitest";
import { classifyYesNo } from "../src/replies.ts";

describe("classifyYesNo plain decline and arrival commitment", () => {
  test("\"not this time\" declines like \"not today\"", () => {
    expect(classifyYesNo("not this time")).toBe("no");
    expect(classifyYesNo("not this time, thanks")).toBe("no");
    expect(classifyYesNo("not today")).toBe("no");
  });

  test("\"see you there\" commits like \"I'll be there\"", () => {
    expect(classifyYesNo("see you there")).toBe("yes");
    expect(classifyYesNo("see you then")).toBe("yes");
    expect(classifyYesNo("I'll be there")).toBe("yes");
  });

  test("a negated arrival still declines", () => {
    expect(classifyYesNo("can't see you there")).toBe("no");
    expect(classifyYesNo("maybe")).toBe("unsure");
  });
});
