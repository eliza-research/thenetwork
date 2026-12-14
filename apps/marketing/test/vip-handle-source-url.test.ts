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

  test("only the first non-route path segment is the profile position", () => {
    // Trailing segments are page names / post ids, not identity candidates.
    expect(
      sourceUrlMatchesHandle("https://www.linkedin.com/in/jane-doe/details/experience", "experience"),
    ).toBe(false);
    expect(
      sourceUrlMatchesHandle("https://www.linkedin.com/in/jane-doe/details/experience", "details"),
    ).toBe(false);
    expect(
      sourceUrlMatchesHandle("https://www.linkedin.com/in/jane-doe/details/experience", "jane-doe"),
    ).toBe(true);
    expect(sourceUrlMatchesHandle("https://x.com/maya_chen/status/123456", "123456")).toBe(false);
    expect(sourceUrlMatchesHandle("https://x.com/maya_chen/status/123456", "maya_chen")).toBe(true);
    // The profile segment still matches when a sub-page follows it.
    expect(sourceUrlMatchesHandle("https://instagram.com/maya.chen/reels", "maya.chen")).toBe(true);
    expect(sourceUrlMatchesHandle("https://www.youtube.com/@maya-builds/videos", "maya-builds")).toBe(true);
    expect(sourceUrlMatchesHandle("https://www.youtube.com/@maya-builds/videos", "videos")).toBe(false);
    expect(sourceUrlMatchesHandle("https://www.linkedin.com/company/acme/people", "acme")).toBe(true);
    expect(sourceUrlMatchesHandle("https://www.linkedin.com/company/acme/people", "people")).toBe(false);
  });

  test("generic subdomains are not identity candidates", () => {
    expect(sourceUrlMatchesHandle("https://in.linkedin.com/in/jane-doe", "in")).toBe(false);
    expect(sourceUrlMatchesHandle("https://in.linkedin.com/in/jane-doe", "jane-doe")).toBe(true);
    expect(sourceUrlMatchesHandle("https://api.x.com/maya_chen", "api")).toBe(false);
    expect(sourceUrlMatchesHandle("https://api.x.com/maya_chen", "maya_chen")).toBe(true);
    expect(sourceUrlMatchesHandle("https://www.x.com/maya_chen", "www")).toBe(false);
    // A real profile subdomain still matches.
    expect(sourceUrlMatchesHandle("https://maya.substack.com/about", "maya")).toBe(true);
  });

  test("empty or missing inputs never match", () => {
    expect(sourceUrlMatchesHandle(null, "maya")).toBe(false);
    expect(sourceUrlMatchesHandle(undefined, "maya")).toBe(false);
    expect(sourceUrlMatchesHandle("https://x.com/maya_chen", "")).toBe(false);
    expect(sourceUrlMatchesHandle("not a url", "maya")).toBe(false);
  });
});
