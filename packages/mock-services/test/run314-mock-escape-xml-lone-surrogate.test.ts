import { describe, expect, test } from "vitest";
import { escapeXml } from "../src/http-helpers.ts";

describe("mock-escape-xml-lone-surrogate", () => {
  test("mock-escape-xml-lone-surrogate", () => {
    expect(escapeXml("a\uD800b")).toBe("ab");
    expect(escapeXml("a<b")).toBe("a&lt;b");
  });
});
