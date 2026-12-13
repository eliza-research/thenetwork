import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("cleanExternalSnippet named entities", () => {
  test("decodes named typographic entities like their numeric forms", () => {
    expect(cleanExternalSnippet("Women&rsquo;s Chess Night &mdash; all levels", 260))
      .toBe("Women\u2019s Chess Night \u2014 all levels");
    expect(cleanExternalSnippet("&ldquo;Beginners&rdquo; Caf&eacute; Social&hellip;", 260))
      .toBe("\u201CBeginners\u201D Caf\u00E9 Social\u2026");
    expect(cleanExternalSnippet("It&#8217;s a &#8220;great&#8221; role", 260))
      .toBe("It\u2019s a \u201Cgreat\u201D role");
  });

  test("still decodes only once", () => {
    expect(cleanExternalSnippet("Fish &amp;rsquo; Chips", 260)).toBe("Fish &rsquo; Chips");
    expect(cleanExternalSnippet("Rock &amp; Roll", 260)).toBe("Rock & Roll");
  });
});
