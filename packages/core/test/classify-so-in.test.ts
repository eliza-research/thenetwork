import { describe, expect, test } from "vitest";
import { classifyYesNo } from "../src/replies.ts";

describe("classifyYesNo emphatic in answers", () => {
  test("reads i'm so/all/totally in as yes, like i'm in", () => {
    expect(classifyYesNo("i'm so in")).toBe("yes");
    expect(classifyYesNo("i'm all in")).toBe("yes");
    expect(classifyYesNo("i'm totally in")).toBe("yes");
    expect(classifyYesNo("i am fully in")).toBe("yes");
    expect(classifyYesNo("i'm in")).toBe("yes");
  });

  test("an interest or a negation is not read as that yes", () => {
    expect(classifyYesNo("i'm so into it")).not.toBe("yes");
    expect(classifyYesNo("i'm not in")).toBe("no");
  });
});
