// Inbound-reply attribution marks an invited VIP as "replied" when the sender
// handle matches the VIP's sourceUrl. A substring test matches the wrong VIP:
// handle "ann" is inside x.com/joanna, "maya" inside x.com/maya_chen, and
// "com"/"in" inside every LinkedIn profile URL. The match must be one whole
// URL segment (or a profile subdomain), never a substring.
import { describe, expect, test } from "vitest";
import { sourceUrlMatchesHandle } from "../src/policy.ts";

describe("sourceUrlMatchesHandle", () => {
  test("a handle that is only a substring of another profile does not match", () => {
    expect(sourceUrlMatchesHandle("https://x.com/joanna", "ann")).toBe(false);
    expect(sourceUrlMatchesHandle("https://x.com/maya_chen", "maya")).toBe(false);
    expect(sourceUrlMatchesHandle("https://www.linkedin.com/in/jane-doe", "jane")).toBe(false);
    expect(sourceUrlMatchesHandle("https://www.linkedin.com/in/jane-doe", "com")).toBe(false);
    expect(sourceUrlMatchesHandle("https://www.linkedin.com/in/jane-doe", "in")).toBe(false);
    expect(sourceUrlMatchesHandle("https://instagram.com/maya.chen/", "chen")).toBe(false);
  });

  test("the exact profile segment still matches", () => {
    expect(sourceUrlMatchesHandle("https://x.com/maya_chen", "@Maya_Chen")).toBe(true);
    expect(sourceUrlMatchesHandle("https://www.linkedin.com/in/jane-doe/", "jane-doe")).toBe(true);
    expect(sourceUrlMatchesHandle("https://instagram.com/maya.chen/", "maya.chen")).toBe(true);
    expect(sourceUrlMatchesHandle("https://www.youtube.com/@maya-builds", "maya-builds")).toBe(true);
    expect(sourceUrlMatchesHandle("https://maya.substack.com/about", "maya")).toBe(true);
    expect(sourceUrlMatchesHandle("https://www.linkedin.com/in/jos%C3%A9-garc%C3%ADa", "josé-garcía")).toBe(true);
  });

  test("empty or missing inputs never match", () => {
    expect(sourceUrlMatchesHandle(null, "maya")).toBe(false);
    expect(sourceUrlMatchesHandle(undefined, "maya")).toBe(false);
    expect(sourceUrlMatchesHandle("https://x.com/maya_chen", "")).toBe(false);
    expect(sourceUrlMatchesHandle("not a url", "maya")).toBe(false);
  });
});
