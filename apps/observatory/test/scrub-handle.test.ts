import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";
describe("scrubText handle masking", () => {
  test("masks a hyphenated handle whole, with no suffix left behind", () => {
    expect(scrubText("venmo: maya-rose", false)).toBe("venmo: [handle]");
    expect(scrubText("my venmo is maya-rose-chen", false)).toBe("my venmo is [handle]");
    expect(scrubText("add me on snap maya_rose-2", false)).toBe("add me on snap [handle]");
  });
  test("still masks plain handles and leaves reveal mode untouched", () => {
    expect(scrubText("insta: maya.rose", false)).toBe("insta: [handle]");
    expect(scrubText("venmo: maya-rose", true)).toBe("venmo: maya-rose");
  });
});
