import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";
import { maskPii } from "../src/pii.ts";

describe("LeakGuard HTML entities", () => {
  test.each([
    "reach me at sam&#64;gmail&#46;com please",
    "reach me at sam&commat;gmail&period;com please",
    "reach me at sam&#x40;gmail&#x2e;com please",
    "reach me at sam&#38;#64;gmail&#46;com please",
    "reach s&#97;m&#64;example&#46;com please",
    "reach sam&#0000064;gmail&#0000046;com please",
  ])("blocks an email written with HTML entities: %s", text => {
    expect(findLeaks(text)).toContain("contact:email");
  });

  test.each([
    "call &#50;&#49;&#50;&#53;&#53;&#53;&#48;&#49;&#48;&#50; tonight",
    "call &#50;&#49;&#50;-&#53;&#53;&#53;-&#48;&#49;&#48;&#50; tonight",
    "call &#53;&#53;&#53;-&#48;&#49;&#48;&#50; tonight",
    "call 212&#45;555&#45;0102 tonight",
  ])("blocks a phone number written with HTML entities: %s", text => {
    expect(findLeaks(text)).toContain("contact:phone");
  });

  test.each([
    ["my ig is &#64;samlee_nyc ok", "contact:handle"],
    ["see example&#46;com for details", "contact:url"],
    ["go to example&period;com&sol;sam now", "contact:url"],
    ["see https&colon;&sol;&sol;example&period;com now", "contact:url"],
  ])("blocks other contact details written with HTML entities: %s", (text, kind) => {
    expect(findLeaks(text)).toContain(kind);
  });

  test.each([
    "Tom & Jerry &amp; friends meet at 5",
    "the html entity &#169; is the copyright sign",
    "use &amp; for an ampersand in markup",
    "a &lt; b and c &gt; d in math",
    "it costs &#36;5 and &#36;10 total",
    "back in &#50;&#48;&#50;&#54; we met",
    "room &#52;&#50; is upstairs",
    "item &#35;42 shipped yesterday",
    "we met on &#49;&#50;&#47;&#48;&#49;&#47;&#50;&#48;&#50;&#54; at noon",
    "about &#53;&#48;&#37; of people agreed",
    "final score &#51;&#45;&#50; last night",
    "code &#999999999; and &#xZZ; are not real",
  ])("keeps ordinary entity text clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });

  test("maskPii masks an email written with HTML entities", () => {
    expect(maskPii("reach me at sam&#64;gmail&#46;com please")).toBe("reach me at [email] please");
    expect(maskPii("call &#50;&#49;&#50;&#53;&#53;&#53;&#48;&#49;&#48;&#50; tonight")).toBe("call [phone] tonight");
  });
});
