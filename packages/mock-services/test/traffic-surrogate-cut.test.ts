import { describe, expect, test } from "vitest";
import { sanitizeHeaders, sanitizeValue } from "../src/traffic.ts";

const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe("traffic sanitising truncation", () => {
  test("a value cut at 500 does not leave half of an emoji", () => {
    const cut = sanitizeValue(`${"a".repeat(499)}\u{1f600}b`) as string;
    expect(cut).toBe("a".repeat(499));
    expect(loneSurrogate.test(cut)).toBe(false);
  });

  test("a whole emoji inside the limit and plain ascii truncation are unchanged", () => {
    expect(sanitizeValue(`${"a".repeat(498)}\u{1f600}`)).toBe(`${"a".repeat(498)}\u{1f600}`);
    expect(sanitizeValue("a".repeat(600))).toBe("a".repeat(500));
  });

  test("a header cut at 200 does not leave half of an emoji", () => {
    const value = `${"a".repeat(199)}\u{1f600}b`;
    const headers = {
      entries: function* () {
        yield ["x-note", value] as [string, string];
      },
    } as unknown as Headers;
    expect(sanitizeHeaders(headers)["x-note"]).toBe("a".repeat(199));
  });
});
