import { describe, expect, test } from "vitest";
import { classifyYesNo } from "../src/replies.ts";

describe("classifyYesNo sit out and bow out", () => {
  test("reads a first-person sit-out or bow-out as no", () => {
    expect(classifyYesNo("I'll sit this one out")).toBe("no");
    expect(classifyYesNo("I have to bow out")).toBe("no");
    expect(classifyYesNo("I'm going to sit this out")).toBe("no");
    expect(classifyYesNo("count me out")).toBe("no");
    expect(classifyYesNo("yes")).toBe("yes");
  });

  test("a plea or advice to sit out is not the speaker declining", () => {
    expect(classifyYesNo("Please don't sit this one out")).toBe("unsure");
    expect(classifyYesNo("You should bow out")).toBe("unsure");
  });
});
