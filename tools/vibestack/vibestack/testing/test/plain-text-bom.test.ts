import { describe, expect, test } from "vitest";
import { plainText, scanSpec } from "../../scan.ts";

describe("plainText byte-order mark", () => {
  test("a leading BOM does not hide the first story heading", () => {
    const text = plainText("spec.md", "\uFEFF## A story\n\nprose\n");
    expect(text.startsWith("## ")).toBe(true);
    expect(scanSpec(text)[0]?.kind).toBe("story");
  });
  test("text without a BOM is unchanged", () => {
    expect(plainText("spec.md", "## A story\n")).toBe("## A story\n");
  });
});
