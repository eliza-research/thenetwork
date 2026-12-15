import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";
describe("scrubText handle masking", () => {
  test("masks a hyphenated handle whole, with no suffix left behind", () => {
    expect(scrubText("venmo: maya-rose", false)).toBe("venmo: [handle]");
    expect(scrubText("my venmo is maya-rose-chen", false)).toBe("my venmo is [handle]");
    expect(scrubText("add me on snap maya_rose-2", false)).toBe("add me on snap [handle]");
  });
  test("masks a hyphenated cashtag whole, with no suffix left behind", () => {
    expect(scrubText("my cash app is $maya-rose", false)).toBe("my cash app is [handle]");
    expect(scrubText("my cashapp is $maya-rose-chen", false)).toBe("my cashapp is [handle]");
    expect(scrubText("cash app: $maya-rose", false)).toBe("cash app: [handle]");
    expect(scrubText("my cashtag is $maya-rose", false)).toBe("my [handle]");
    expect(scrubText("my cash app is $maya", false)).toBe("my cash app is [handle]");
    expect(scrubText("cash app is down today", false)).toBe("cash app is down today");
    expect(scrubText("my cash app is $maya-rose", true)).toBe("my cash app is $maya-rose");
  });
  test("a handle named through its descriptor is masked, not the descriptor word", () => {
    expect(scrubText("my insta handle is maya.rose", false)).toBe("my insta handle is [handle]");
    expect(scrubText("my venmo username is maya-rose", false)).toBe("my venmo username is [handle]");
    expect(scrubText("my insta handle: maya.rose", false)).toBe("my insta handle: [handle]");
    expect(scrubText("my cash app handle is $maya-rose", false)).toBe("my cash app handle is [handle]");
    expect(scrubText("my insta handle is maya.rose", true)).toBe("my insta handle is maya.rose");
  });
  test("still masks plain handles and leaves reveal mode untouched", () => {
    expect(scrubText("insta: maya.rose", false)).toBe("insta: [handle]");
    expect(scrubText("venmo: maya-rose", true)).toBe("venmo: maya-rose");
  });
});
