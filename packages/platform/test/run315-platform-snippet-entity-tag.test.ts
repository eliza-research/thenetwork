import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("platform-snippet-entity-tag", () => {
  test("platform-snippet-entity-tag", () => {
    expect(cleanExternalSnippet("&lt;b&gt;bold&lt;/b&gt; &amp; bright", 100)).toBe("<b>bold</b> & bright");
    expect(cleanExternalSnippet("<b>bold</b> text", 100)).toBe("bold text");
  });
});
