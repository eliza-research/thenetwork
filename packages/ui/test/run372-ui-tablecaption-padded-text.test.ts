import { describe, expect, test } from "vitest";
import { tableCaptionOf } from "../src/components/Table.tsx";

describe("ui-tablecaption-padded-text", () => {
  test("ui-tablecaption-padded-text", () => {
    expect(tableCaptionOf("  Members  ")).toBe("Members");
    expect(tableCaptionOf("Members")).toBe("Members"); expect(tableCaptionOf("Cases")).toBe("Cases");
  });
});
