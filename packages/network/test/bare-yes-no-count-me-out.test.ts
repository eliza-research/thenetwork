import { describe, expect, test } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("count me out bare answer", () => {
  test("count me out reads as no, like count me in reads as yes", () => {
    expect(bareYesNoAnswer("count me in")).toBe("yes");
    expect(bareYesNoAnswer("count me out")).toBe("no");
    expect(bareYesNoAnswer("Count me out.")).toBe("no");
    expect(bareYesNoAnswer("count me out please")).toBe("no");
  });

  test("a group or hedged answer stays unread", () => {
    expect(bareYesNoAnswer("count us out")).toBeUndefined();
    expect(bareYesNoAnswer("maybe")).toBeUndefined();
  });
});
