import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("plat-snippet-named-entities", () => {
  test("plat-snippet-named-entities", () => {
    expect(cleanExternalSnippet("Sketch &mdash; walk &hellip; it&rsquo;s on", 100)).toBe("Sketch \u2014 walk \u2026 it\u2019s on");
    expect(cleanExternalSnippet("Fish &amp; chips", 100)).toBe("Fish & chips");
  });
});
